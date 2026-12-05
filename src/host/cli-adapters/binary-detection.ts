import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import type { CodingNsCliDetection } from '../../shared/contracts/cli-adapter.js'
import { commandEnvironment, resolveCommandPath, resolvePosixCommandPath, runAsyncCommand, WINDOWS } from './process-utils.js'
import { missingOverrideDiagnostic, readAdapterInstallLocationOverride, resolveOverrideBinaries } from './install-location-override.js'

export interface RpcBinaryOptions {
  readonly adapterId?: string
  readonly binaries: readonly string[]
  readonly spawnSync?: typeof spawnSync
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly versionArgs?: readonly string[]
  readonly timeout?: number
  readonly parseVersion?: (output: string) => string | null
  /** OpenCode 旧协议允许成功退出但不返回语义版本，保持这一兼容行为。 */
  readonly allowUnknownVersion?: boolean
  readonly resolveWindowsCommand?: boolean
}

const absent: CodingNsCliDetection = { installed: false, version: null, command: null }
const messages = {
  launch: 'CLI 已找到或返回异常，但启动失败，请检查运行依赖后重新检测。',
  timeout: 'CLI 版本探测超时，请重新检测。',
  version: 'CLI 已运行，但未能识别版本输出。',
  protocol: 'CLI 不支持适配器需要的协议。',
} as const

/** 不回传原始 stderr、环境或参数，避免诊断泄露 Provider 凭据。 */
export function failedDetection(reason: NonNullable<CodingNsCliDetection['detectionFailure']>): CodingNsCliDetection {
  return { ...absent, detectionFailure: reason, diagnostic: messages[reason] }
}

/** 所有命令型适配器共用探测与兜底规则；一个别名失败不会掩盖后续可用入口。 */
export async function detectBinary(options: RpcBinaryOptions): Promise<CodingNsCliDetection> {
  const run = options.spawnSync ?? spawnSync
  const parseVersion = options.parseVersion ?? ((output: string) => output.match(/\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/u)?.[0] ?? null)
  const override = options.adapterId === undefined
    ? null
    : readAdapterInstallLocationOverride(options.adapterId, { ...process.env, ...options.environment })
  let binaries = options.binaries
  if (override !== null) {
    const resolved = resolveOverrideBinaries(override, options.binaries)
    if (resolved.kind === 'missing') {
      return { ...absent, detectionFailure: 'launch', diagnostic: resolved.diagnostic }
    }
    binaries = resolved.binaries
  }
  let failure: CodingNsCliDetection | undefined
  for (const command of binaries) {
    const preferred = override === null && WINDOWS && options.resolveWindowsCommand ? await resolveCommandPath(command, run) : undefined
    const candidate = preferred ?? command
    const direct = await probe(candidate)
    if (direct.detection.installed) return direct.detection
    const resolved = override !== null ? null : (preferred === undefined ? await resolveCommandPath(command, run) : preferred)
    if (resolved !== null && resolved !== candidate) {
      const fallback = await probe(resolved)
      if (fallback.detection.installed) return fallback.detection
      failure ??= fallback.detection.detectionFailure === undefined ? failedDetection('launch') : fallback.detection
    } else if (direct.detection.detectionFailure !== undefined) failure ??= direct.detection
    else if (resolved !== null && !isMissing(direct.result)) failure ??= failedDetection('launch')
  }
  if (override !== null) {
    return failure ?? { ...absent, detectionFailure: 'launch', diagnostic: missingOverrideDiagnostic(override.envVar, false) }
  }
  return failure ?? { ...absent }

  async function probe(command: string): Promise<{ detection: CodingNsCliDetection; result: SpawnSyncReturns<string> }> {
    let result: SpawnSyncReturns<string>
    try {
      const environment = { ...commandEnvironment(command), ...options.environment }
      // Retain the executable that actually supplied this version, even if a later login shell changes PATH.
      if (run === spawnSync && !WINDOWS) command = await resolvePosixCommandPath(command, environment.PATH ?? '') ?? command
      result = await runAsyncCommand(run, command, options.versionArgs ?? ['--version'], {
        timeout: options.timeout ?? 3_000, shell: WINDOWS, env: environment,
      })
    } catch (error) {
      result = { status: null, stdout: '', stderr: '', error: error as Error } as SpawnSyncReturns<string>
    }
    const version = parseVersion(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
    if (result.status === 0 && (version !== null || options.allowUnknownVersion)) {
      return { detection: { installed: true, version, command }, result }
    }
    const reason = probeFailure(result)
    return { detection: reason === undefined ? absent : failedDetection(reason), result }
  }
}

/** 只有真正执行失败才报告错误；找不到候选名称允许继续尝试其他别名。 */
export function probeFailure(result: SpawnSyncReturns<string>, found = false): CodingNsCliDetection['detectionFailure'] {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code
  if (result.signal || code === 'ETIMEDOUT' || (result.error as Error & { killed?: boolean } | undefined)?.killed) return 'timeout'
  if (result.status === 0) return 'version'
  if (isMissing(result)) return undefined
  // execFile 把普通非零退出也包装成 Error，数字 code 本身不能证明 CLI 已找到。
  if (found || (result.error !== undefined && typeof code !== 'number') || (result.status !== null && ![1, 127, 9009].includes(result.status))) return 'launch'
  return undefined
}

function isMissing(result: SpawnSyncReturns<string>): boolean {
  return (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' || result.status === 127 || result.status === 9009
}
