import { randomBytes } from 'node:crypto'
import type {
  CuaExecutionResult,
  CuaProgramTool,
  ExternalComputerUseAdapter,
} from '../../dsh-capabilities/host/computer-use-adapter.js'

type Dispatch = (body: unknown, signal: AbortSignal) => Promise<CuaExecutionResult>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const fail = (text: string): CuaExecutionResult => ({ ok: false, content: [{ type: 'text', text }] })

/** Per-turn DSH Computer Use bridge bound to the live DSH Agent. */
export class CuaBridge {
  private readonly credentials = new WeakMap<object, Map<string, string>>()
  private readonly active = new Map<string, { token: string; dispatch: Dispatch; abort: AbortController }>()

  token(sessionId: string): string | undefined {
    return this.active.get(sessionId)?.token
  }

  authorize(token: string): Dispatch | undefined {
    for (const entry of this.active.values()) if (entry.token === token) return entry.dispatch
    return undefined
  }

  clear(): void {
    for (const entry of this.active.values()) entry.abort.abort()
    this.active.clear()
  }

  async bind(
    adapter: ExternalComputerUseAdapter,
    sessionId: string,
    provider: string,
    declarations: unknown,
    signal: AbortSignal,
  ): Promise<(() => void) | undefined> {
    if (!sessionId || signal.aborted) return undefined
    const agent = adapter.agent(sessionId)
    if (!agent) return undefined
    const tool = await adapter.resolveProgramTool(agent, declarations)
    if (!tool || signal.aborted || adapter.agent(sessionId) !== agent) return undefined

    const tokens = this.credentials.get(agent) ?? new Map<string, string>()
    this.credentials.set(agent, tokens)
    const token = tokens.get(provider) ?? randomBytes(32).toString('hex')
    tokens.set(provider, token)

    const abort = new AbortController()
    let queue: Promise<unknown> = Promise.resolve()
    let currentRunAbort: AbortController | undefined
    let resetting: Promise<CuaExecutionResult> | undefined

    const serialize = <T>(run: () => Promise<T>): Promise<T> => {
      const next = queue.then(run, run)
      queue = next.catch(() => undefined)
      return next
    }

    const dispatch: Dispatch = async (body, requestSignal) => {
      const combined = AbortSignal.any([signal, abort.signal, requestSignal])
      if (combined.aborted || adapter.agent(sessionId) !== agent) {
        return fail('DSH Computer Use session is no longer active.')
      }
      if (!isRecord(body)) return fail('Invalid Computer Use request.')
      const toolName = body.toolName
      const args = isRecord(body.args) ? body.args : {}

      if (toolName === 'cua_get_api_reference') {
        try {
          return await adapter.readApiReference(agent)
        } catch (error) {
          return fail(formatError('Failed to read DSH Computer Use API reference', error))
        }
      }

      if (toolName === 'cua_reset') {
        if (resetting === undefined) {
          resetting = (async () => {
            currentRunAbort?.abort()
            await queue.catch(() => undefined)
            try {
              return await adapter.reset(agent, tool)
            } catch (error) {
              return fail(formatError('Failed to reset DSH Computer Use environment', error))
            } finally {
              resetting = undefined
            }
          })()
        }
        return resetting
      }

      if (toolName === 'cua_run_code') {
        return runSerializedProgram(adapter, agent, tool, args, combined, {
          waitReset: async () => { while (resetting !== undefined) await resetting },
          serialize,
          setRunAbort: controller => { currentRunAbort = controller },
        })
      }

      return fail(`Unknown Computer Use tool: ${String(toolName)}`)
    }

    this.active.get(sessionId)?.abort.abort()
    this.active.set(sessionId, { token, dispatch, abort })
    return () => {
      abort.abort()
      currentRunAbort?.abort()
      if (this.active.get(sessionId)?.abort === abort) this.active.delete(sessionId)
    }
  }
}

async function runSerializedProgram(
  adapter: ExternalComputerUseAdapter,
  agent: object,
  tool: CuaProgramTool,
  args: Record<string, unknown>,
  combined: AbortSignal,
  controls: {
    readonly waitReset: () => Promise<void>
    readonly serialize: <T>(run: () => Promise<T>) => Promise<T>
    readonly setRunAbort: (controller: AbortController | undefined) => void
  },
): Promise<CuaExecutionResult> {
  return controls.serialize(async () => {
    await controls.waitReset()
    if (combined.aborted) return fail('Computer Use call cancelled.')
    const runAbort = new AbortController()
    controls.setRunAbort(runAbort)
    const operation = AbortSignal.any([combined, runAbort.signal])
    try {
      return await adapter.runCode(agent, tool, args, operation)
    } catch (error) {
      if (operation.aborted) return fail('Computer Use call cancelled.')
      return fail(formatError('Computer Use execution failed', error))
    } finally {
      controls.setRunAbort(undefined)
    }
  })
}

function formatError(prefix: string, error: unknown): string {
  const detail = error instanceof Error ? error.message.trim() : String(error ?? '').trim()
  return detail ? `${prefix}: ${detail}` : `${prefix}. Verify the desktop state before retrying.`
}
