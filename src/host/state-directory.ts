import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 新的状态目录环境变量。 */
export const STATE_DIR_ENV = 'DMA_STATE_DIR'
/** 旧版状态目录环境变量；继续生效，保证已有启动脚本不用改。 */
export const LEGACY_STATE_DIR_ENV = 'CODINGNS4DSH_STATE_DIR'
/** 老用户已有的状态目录名（`~/.config/codingns4dsh`）。存在就继续用，不搬家。 */
export const LEGACY_STATE_DIR_NAME = 'codingns4dsh'
/** 全新安装使用的状态目录名（`~/.config/dma`）。 */
export const DEFAULT_STATE_DIR_NAME = 'dma'

export interface ResolveStateDirectoryOptions {
  /** 调用方显式指定的目录（例如测试或 Feature 选项）；去掉空白后非空才生效。 */
  readonly explicit?: string | undefined
  readonly env?: NodeJS.ProcessEnv
  readonly homeDir?: string
  /** 测试注入；默认读真实文件系统。 */
  readonly exists?: (path: string) => boolean
}

/**
 * 解析 Host 本地状态目录。优先级从高到低：
 * 1. 显式参数；
 * 2. 环境变量 `DMA_STATE_DIR`，其次旧变量 `CODINGNS4DSH_STATE_DIR`（空串和纯空白都当作没设置）；
 * 3. `~/.config/codingns4dsh` 已存在：继续使用，不自动搬迁，
 *    加密文件和密钥文件因此始终待在同一个目录里，降级回旧版也能直接读；
 * 4. 否则使用 `~/.config/dma`。
 *
 * 只做路径解析，不创建目录；各存储在写入时自己创建。
 */
export function resolveStateDirectory(options: ResolveStateDirectoryOptions = {}): string {
  const explicit = options.explicit?.trim()
  if (explicit) return explicit
  const env = options.env ?? process.env
  const fromEnv = env[STATE_DIR_ENV]?.trim() || env[LEGACY_STATE_DIR_ENV]?.trim()
  if (fromEnv) return fromEnv
  const configRoot = join(options.homeDir ?? homedir(), '.config')
  const legacy = join(configRoot, LEGACY_STATE_DIR_NAME)
  if ((options.exists ?? existsSync)(legacy)) return legacy
  return join(configRoot, DEFAULT_STATE_DIR_NAME)
}

/** 读取"所有者 ID"环境变量时同样要处理空串，避免 `??` 把空串当有效值。 */
export function readTrimmedEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[name]?.trim()
  return value ? value : undefined
}
