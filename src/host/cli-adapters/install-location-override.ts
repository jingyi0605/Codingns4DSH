import { statSync } from 'node:fs'
import { join } from 'node:path'
import { environmentValue } from './windows-command-environment.js'

export interface AdapterInstallLocationOverride {
  readonly envVar: string
  readonly path: string
}

export type ResolvedOverrideBinaries =
  | { readonly kind: 'candidates'; readonly binaries: readonly string[] }
  | { readonly kind: 'missing'; readonly diagnostic: string }

const WINDOWS_EXECUTABLE_EXTENSIONS = ['.exe', '.com', '.cmd', '.bat'] as const

const OVERRIDE_ENV_ALIASES: Readonly<Record<string, readonly string[]>> = {
  zcode: ['ZCODE_APP_PATH', 'ZCODE_CLI_PATH'],
  codebuddy: ['CODEBUDDY_CLI_PATH', 'CODEBUDDY_CN_CLI_PATH'],
  doubao: ['CODINGNS_DOUBAO_APP_PATH'],
}

/** 外部 Agent 安装位置覆盖的统一环境变量名，例如 `zcode` → `CODINGNS_AGENT_ZCODE_PATH`。 */
export function adapterInstallPathEnvVar(adapterId: string): string {
  const normalized = adapterId.trim().toUpperCase().replace(/[^A-Z0-9]+/gu, '_').replace(/^_+|_+$/gu, '')
  return `CODINGNS_AGENT_${normalized}_PATH`
}

/** 按优先级返回指定适配器的安装位置覆盖环境变量（统一命名优先，保留既有产品别名）。 */
export function adapterInstallPathEnvVars(adapterId: string): readonly string[] {
  const canonical = adapterInstallPathEnvVar(adapterId)
  const aliases = OVERRIDE_ENV_ALIASES[adapterId] ?? []
  return [...new Set([canonical, ...aliases])]
}

/** 读取指定适配器的安装目录/可执行路径覆盖；未配置时返回 null，保持原有默认探测不变。 */
export function readAdapterInstallLocationOverride(
  adapterId: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): AdapterInstallLocationOverride | null {
  for (const envVar of adapterInstallPathEnvVars(adapterId)) {
    const value = environmentValue(environment, envVar)?.trim()
    if (value) return { envVar, path: value }
  }
  return null
}

/** 配置了安装位置但目标不存在或无可执行入口时的脱敏提示（不回显敏感环境变量值）。 */
export function missingOverrideDiagnostic(envVar: string, directoryWithoutExecutable = false): string {
  if (directoryWithoutExecutable) {
    return `指定的安装目录中未找到可执行入口，请检查环境变量 ${envVar} 配置的路径后重新检测。`
  }
  return `指定的安装位置不存在，请检查环境变量 ${envVar} 配置的路径后重新检测。`
}

/** 默认位置未检测到 Agent 时，告知用户可通过统一环境变量指定自定义安装目录或可执行路径。 */
export function uninstalledOverrideHint(displayName: string, adapterId: string): string {
  const envVar = adapterInstallPathEnvVar(adapterId)
  if (adapterId === 'workbuddy') {
    return `未找到 ${displayName} 安装。如安装在自定义目录（例如非系统盘），可配置环境变量 ${envVar}（安装目录）或 WORKBUDDY_CLI_PATH 后重新检测。`
  }
  return `未找到 ${displayName} 安装。如安装在自定义目录（例如非系统盘），可配置环境变量 ${envVar} 指定安装目录或可执行路径后重新检测。`
}

/**
 * 将覆盖路径解析为可执行候选列表：
 * - 文件：直接作为唯一候选；
 * - 目录：在目录本身及 `bin/` 子目录下匹配候选命令（Windows 同时补齐 .exe/.com/.cmd/.bat）；
 * - 不存在或目录中无匹配入口：返回明确缺失诊断，不静默回退默认探测。
 */
export function resolveOverrideBinaries(
  override: AdapterInstallLocationOverride,
  binaries: readonly string[],
  platform: NodeJS.Platform = process.platform,
): ResolvedOverrideBinaries {
  let stats: ReturnType<typeof statSync>
  try {
    stats = statSync(override.path)
  } catch {
    return { kind: 'missing', diagnostic: missingOverrideDiagnostic(override.envVar, false) }
  }
  if (stats.isFile()) return { kind: 'candidates', binaries: [override.path] }
  if (!stats.isDirectory()) return { kind: 'missing', diagnostic: missingOverrideDiagnostic(override.envVar, false) }

  const names = new Set<string>()
  for (const binary of binaries) {
    const trimmed = binary.trim()
    if (trimmed === '') continue
    names.add(trimmed)
    if (platform === 'win32' && !/\.(?:exe|com|cmd|bat)$/iu.test(trimmed)) {
      for (const extension of WINDOWS_EXECUTABLE_EXTENSIONS) names.add(`${trimmed}${extension}`)
    }
  }
  const matched: string[] = []
  const seen = new Set<string>()
  for (const directory of [override.path, join(override.path, 'bin')]) {
    for (const name of names) {
      const candidate = join(directory, name)
      const key = platform === 'win32' ? candidate.toLowerCase() : candidate
      if (seen.has(key)) continue
      try {
        if (statSync(candidate).isFile()) {
          seen.add(key)
          matched.push(candidate)
        }
      } catch {
        // 继续尝试下一个候选文件名。
      }
    }
  }
  if (matched.length === 0) {
    return { kind: 'missing', diagnostic: missingOverrideDiagnostic(override.envVar, true) }
  }
  return { kind: 'candidates', binaries: matched }
}
