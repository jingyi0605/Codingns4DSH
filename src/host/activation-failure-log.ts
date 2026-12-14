import type { Context } from '@deepseek-ai/cordis'
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { CODINGNS_VERSION } from '../shared/contracts/version.js'
import { debugWarn } from '../shared/debug.js'

/**
 * 把组件启动失败的原因写进状态目录。
 *
 * 官方插件管理器热安装、热启用时，只要 Profile 里有一个组件没启动起来就判定启用失败，
 * 随后自动回滚。具体报错只返回给界面弹窗，操作记录里只有 `operation-error`，Desktop
 * 主进程的控制台也不落盘，进程一重启证据就没了。这里监听所有组件（包括官方组件）进入
 * 失败状态的时刻，把组件名、所属条目和错误栈追加到 JSONL，供事后定位。
 *
 * 写入只在失败和入口启停时发生，失败本身很少，不会给 Host 带来持续开销。
 * @module codingns4dsh/activation-failure-log
 */

/** 日志文件名，位于 `<状态目录>/logs/` 下。 */
export const ACTIVATION_LOG_FILENAME = 'host-activation.jsonl'
/** 超过这个大小就把当前文件轮转成 `.1`，只保留一份历史。 */
export const ACTIVATION_LOG_MAX_BYTES = 1024 * 1024
/** 单条错误栈的最大长度，避免异常对象把日志撑爆。 */
const MAX_STACK_CHARS = 8_000
/** Cordis Fiber 的失败状态。 */
const FIBER_FAILED = 3
/**
 * 已记录过的失败，放在进程级位置。新旧两个版本的模块、或者主入口与目录选择器入口
 * 都会各自挂监听，同一次失败只应写一行。
 */
const RECORDED_KEY = Symbol.for('codingns4dsh.activation-failure-log.recorded')

/** 本模块用到的 Fiber 字段；Cordis 的完整类型不属于插件边界。 */
interface FiberLike {
  readonly name?: string
  readonly state?: number
  readonly _error?: unknown
  readonly entry?: { readonly options?: { readonly id?: string; readonly name?: string } }
  readonly parent?: { readonly fiber?: FiberLike }
}

interface LoaderLike {
  entries(): Iterable<{ readonly fiber?: unknown }>
}

type ContextLike = Pick<Context, 'on'> & {
  readonly loader?: LoaderLike
}

export interface ActivationLogRecord {
  readonly time: string
  readonly event: 'apply' | 'dispose' | 'failed'
  readonly pid: number
  readonly pluginVersion: string
  /** 写下这条记录的入口，便于区分主入口和目录选择器入口。 */
  readonly source: string
  readonly fiber?: string
  readonly entryId?: string
  readonly entryName?: string
  readonly error?: { readonly name?: string; readonly message: string; readonly stack?: string }
}

export interface ActivationFailureLogOptions {
  /** 写下记录的入口名。 */
  readonly source: string
  readonly filePath?: string
  readonly now?: () => Date
  /** 测试注入；默认追加到文件。 */
  readonly write?: (record: ActivationLogRecord) => Promise<void>
}

/** 默认日志路径：`$CODINGNS4DSH_STATE_DIR/logs/`，未设置时用 `~/.config/codingns4dsh/logs/`。 */
export function resolveActivationLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const stateDirectory = env.CODINGNS4DSH_STATE_DIR?.trim() || join(homedir(), '.config', 'codingns4dsh')
  return join(stateDirectory, 'logs', ACTIVATION_LOG_FILENAME)
}

/**
 * 开始记录组件启动失败。监听随当前组件一起释放。
 * @returns 用于写入入口自身启停事件的函数。
 */
export function installActivationFailureLog(
  ctx: ContextLike,
  options: ActivationFailureLogOptions,
): (event: 'apply' | 'dispose') => void {
  const now = options.now ?? (() => new Date())
  const write = options.write ?? createFileWriter(options.filePath ?? resolveActivationLogPath())
  const base = (): Pick<ActivationLogRecord, 'time' | 'pid' | 'pluginVersion' | 'source'> => ({
    time: now().toISOString(),
    pid: process.pid,
    pluginVersion: CODINGNS_VERSION,
    source: options.source,
  })
  const emit = (record: ActivationLogRecord): void => {
    void write(record).catch((error: unknown) => {
      debugWarn('codingns4dsh: 写入组件启动诊断失败', error)
    })
  }
  const recordFailure = (fiber: FiberLike): void => {
    if (fiber.state !== FIBER_FAILED || !markRecorded(fiber)) return
    const entry = owningEntry(fiber)
    emit({
      ...base(),
      event: 'failed',
      ...(fiber.name === undefined ? {} : { fiber: fiber.name }),
      ...(entry?.id === undefined ? {} : { entryId: entry.id }),
      ...(entry?.name === undefined ? {} : { entryName: entry.name }),
      error: describeError(fiber._error),
    })
  }

  // 诊断本身不能让入口启动失败：监听或扫描出错只打调试日志。
  try {
    ctx.on('internal/status' as never, ((fiber: FiberLike) => { recordFailure(fiber) }) as never, { global: true } as never)
  } catch (error) {
    debugWarn('codingns4dsh: 无法监听组件状态', error)
  }
  // 本入口启动前就已失败的组件不会再发状态事件，挂监听时补扫一遍。
  try {
    for (const entry of ctx.loader?.entries() ?? []) {
      if (typeof entry.fiber === 'object' && entry.fiber !== null) recordFailure(entry.fiber as FiberLike)
    }
  } catch (error) {
    debugWarn('codingns4dsh: 扫描已失败组件时出错', error)
  }

  return (event) => { emit({ ...base(), event }) }
}

/** 同一个 Fiber 的同一个错误只记一次。 */
function markRecorded(fiber: FiberLike): boolean {
  const store = globalThis as unknown as Record<symbol, WeakMap<object, unknown> | undefined>
  const recorded = store[RECORDED_KEY] ??= new WeakMap<object, unknown>()
  if (recorded.has(fiber) && recorded.get(fiber) === fiber._error) return false
  recorded.set(fiber, fiber._error)
  return true
}

/** inject 子组件没有自己的 Loader 条目，向上找到所属条目。 */
function owningEntry(fiber: FiberLike): { id?: string; name?: string } | undefined {
  let current: FiberLike | undefined = fiber
  for (let depth = 0; current !== undefined && depth < 32; depth += 1) {
    const options = current.entry?.options
    if (options !== undefined) return { ...(options.id === undefined ? {} : { id: options.id }), ...(options.name === undefined ? {} : { name: options.name }) }
    current = current.parent?.fiber
  }
  return undefined
}

function describeError(error: unknown): NonNullable<ActivationLogRecord['error']> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack === undefined ? {} : { stack: error.stack.slice(0, MAX_STACK_CHARS) }),
    }
  }
  return { message: error === undefined ? '(no recorded error)' : String(error) }
}

/** 串行追加，超过上限先轮转。 */
function createFileWriter(filePath: string): (record: ActivationLogRecord) => Promise<void> {
  let queue: Promise<void> = Promise.resolve()
  return (record) => {
    const run = async (): Promise<void> => {
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
      const size = await stat(filePath).then((info) => info.size, () => 0)
      if (size > ACTIVATION_LOG_MAX_BYTES) await rename(filePath, `${filePath}.1`)
      await appendFile(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    }
    const next = queue.then(run, run)
    queue = next.catch(() => {})
    return next
  }
}
