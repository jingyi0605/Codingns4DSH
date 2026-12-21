/**
 * 老用户从 `@jingyi0605/codingns4dsh` 升级到 `@jingyi0605/dsh-more-agents` 时的设置继承。
 *
 * 为什么要显式迁移：DSH 把用户设置存成 `cordis.patch.yml` 里按 `id` + `name` 匹配的补丁行。
 * 包名改了以后，旧行的 `id`/`name` 都对不上新条目，DSH 只会打一条警告然后跳过，
 * 用户的设置就悄悄丢了。所以新包启动时自己把旧行里的 `config` 读出来：
 *
 * 1. 新条目还没有用户配置时，本次启动先按旧配置生效（终端开关只在启动时读取一次，必须赶在它之前）；
 * 2. 新条目激活后，把旧配置写进新条目，让它变成正式设置；
 * 3. 在状态目录按 Profile 写一个"已迁移"标记，之后用户重置设置也不会再把旧配置灌回来。
 *
 * 旧 YAML 行保持原样不删，用户随时可以降级回旧包。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isMap, isScalar, isSeq, parseDocument, visit, type Document } from 'yaml'
import {
  CODINGNS_CURRENT_SETTINGS_ENTRY_ID,
  CODINGNS_SETTINGS_ENTRY_IDS,
  type CodingNsSettings,
} from '../shared/contracts/config.js'
import type { DshHostSettingsProvider } from '../dsh-capabilities/host/config-forms-adapter.js'
import { debugInfo, debugWarn } from '../shared/debug.js'

export type LegacyMigrationStatus =
  /** 没有找到旧条目的用户配置，无事可做。 */
  | 'no-legacy'
  /** 新条目已经有用户配置，不覆盖；同时记标记，防止日后重置时回灌旧配置。 */
  | 'new-configured'
  /** 状态目录里已有"已迁移"标记。 */
  | 'already-migrated'
  /** 旧配置里含 `!!js` 等自定义标签，不能安全地自动搬，需要用户手动处理。 */
  | 'blocked-js'
  /** YAML 读取或解析失败。 */
  | 'unreadable'
  /** 需要迁移：先回退生效旧配置，再写入新条目。 */
  | 'pending'

export interface LegacyMigrationPlan {
  readonly status: LegacyMigrationStatus
  readonly legacyConfig?: Record<string, unknown>
  /** 旧配置来自哪个文件，用于日志和手动提示。 */
  readonly sourcePath?: string
  /** 给用户看的说明（仅 `blocked-js` / `unreadable` 有）。 */
  readonly message?: string
}

export interface PlanLegacyMigrationInput {
  readonly profileName: string
  /** 补丁文件，按优先级从低到高排列；同一 ID 后面的文件覆盖前面的。 */
  readonly patchPaths: readonly string[]
  readonly stateDirectory: string
  readonly readText?: (path: string) => Promise<string | null>
}

const CORE_YAML_TAG = /^tag:yaml\.org,2002:(?:str|int|float|bool|null|map|seq|omap|set|binary|timestamp|pairs)$/u
const MARKER_VERSION = 1

/** 旧条目 ID：当前包名之外的所有 ID，按优先级排列。 */
const LEGACY_ENTRY_IDS = CODINGNS_SETTINGS_ENTRY_IDS.filter((id) => id !== CODINGNS_CURRENT_SETTINGS_ENTRY_ID)

/** 读取补丁文件并决定是否需要迁移。只读，不写任何文件。 */
export async function planLegacyMigration(input: PlanLegacyMigrationInput): Promise<LegacyMigrationPlan> {
  const readText = input.readText ?? readOptionalText
  if (await readMarker(input.stateDirectory, input.profileName) !== null) return { status: 'already-migrated' }

  let legacy: { config: Record<string, unknown>; path: string; id: string; blocked: boolean } | undefined
  let newConfigured = false
  for (const path of input.patchPaths) {
    let text: string | null
    try { text = await readText(path) } catch (error) {
      return { status: 'unreadable', sourcePath: path, message: `无法读取 ${path}：${errorText(error)}` }
    }
    if (text === null || text.trim() === '') continue
    // 补丁文件里和本包无关的 `!!js` 不影响迁移，所以用宽松解析，只检查旧配置子树。
    const document = parseDocument(text, { logLevel: 'silent' })
    if (document.errors.length > 0) {
      return { status: 'unreadable', sourcePath: path, message: `无法解析 ${path}：${document.errors[0]?.message ?? 'YAML 无效'}` }
    }
    const rows = readPatchRows(document)
    if (rows.some((row) => row.id === CODINGNS_CURRENT_SETTINGS_ENTRY_ID && row.hasConfig)) newConfigured = true
    // 同一个文件里：多个旧 ID 按优先级取第一个有配置的，同一 ID 取最后一条带 config 的记录。
    // 不同文件之间：后面的文件覆盖前面的（DSH Home 的全局补丁优先于 Profile 补丁）。
    for (const id of LEGACY_ENTRY_IDS) {
      const last = [...rows].reverse().find((row) => row.id === id && row.hasConfig)
      if (last === undefined) continue
      legacy = { config: last.config, path, id, blocked: last.hasCustomTag }
      break
    }
  }
  if (newConfigured) return { status: 'new-configured' }
  if (legacy === undefined) return { status: 'no-legacy' }
  if (legacy.blocked) {
    return {
      status: 'blocked-js',
      sourcePath: legacy.path,
      message: `${legacy.path} 里旧设置含有 !!js 自定义表达式，无法安全地自动迁移。请手动把 ${legacy.id} 的 config 复制到 ${CODINGNS_CURRENT_SETTINGS_ENTRY_ID} 条目，旧设置不会被删除。`,
    }
  }
  return { status: 'pending', legacyConfig: legacy.config, sourcePath: legacy.path }
}

interface PatchRow {
  readonly id: string
  readonly hasConfig: boolean
  readonly config: Record<string, unknown>
  readonly hasCustomTag: boolean
}

function readPatchRows(document: Document.Parsed): PatchRow[] {
  const root = document.contents
  if (!isSeq(root)) return []
  const rows: PatchRow[] = []
  for (const item of root.items) {
    if (!isMap(item)) continue
    const id = item.get('id')
    if (typeof id !== 'string') continue
    const configNode = item.get('config', true)
    if (configNode === undefined || configNode === null) {
      rows.push({ id, hasConfig: false, config: {}, hasCustomTag: false })
      continue
    }
    let hasCustomTag = false
    visit(configNode as never, {
      Node(_key, node) {
        const tag = (node as { tag?: string }).tag
        if (typeof tag === 'string' && !CORE_YAML_TAG.test(tag)) hasCustomTag = true
      },
    })
    const value = isScalar(configNode) ? configNode.value : (configNode as { toJSON(): unknown }).toJSON()
    const config = isPlainObject(value) ? value : undefined
    // config 不是对象（例如 null、字符串）时视为没有可迁移的配置。
    rows.push({ id, hasConfig: config !== undefined, config: config ?? {}, hasCustomTag })
  }
  return rows
}

/** 迁移标记所在路径；每个 Profile 一个文件。 */
export function legacyMigrationMarkerPath(stateDirectory: string, profileName: string): string {
  return join(stateDirectory, 'migrations', `legacy-package-${profileName.replace(/[^A-Za-z0-9._-]/gu, '_') || 'default'}.json`)
}

async function readMarker(stateDirectory: string, profileName: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(legacyMigrationMarkerPath(stateDirectory, profileName), 'utf8')) as unknown
  } catch {
    return null
  }
}

export async function writeLegacyMigrationMarker(
  stateDirectory: string,
  profileName: string,
  outcome: 'migrated' | 'new-configured',
  now: () => Date = () => new Date(),
): Promise<void> {
  const path = legacyMigrationMarkerPath(stateDirectory, profileName)
  await mkdir(join(stateDirectory, 'migrations'), { recursive: true, mode: 0o700 })
  await writeFile(path, `${JSON.stringify({ version: MARKER_VERSION, outcome, at: now().toISOString() }, null, 2)}\n`, { mode: 0o600 })
}

/** 补丁文件候选路径：Profile 补丁在前，DSH Home 全局补丁在后（后者优先）。 */
export function resolveLegacyPatchPaths(profileContext: { readonly patchPath?: unknown; readonly home?: unknown } | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const paths: string[] = []
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.trim() !== '' && !paths.includes(value)) paths.push(value)
  }
  add(profileContext?.patchPath)
  const home = typeof profileContext?.home === 'string' && profileContext.home.trim() !== ''
    ? profileContext.home
    : env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  add(join(home, 'cordis.patch.yml'))
  return paths
}

export interface LegacyMigrationController {
  readonly plan: LegacyMigrationPlan
  /** 迁移期间按旧配置生效的完整设置；不在迁移中时为 undefined。 */
  fallbackSettings(): CodingNsSettings | undefined
  /** 写入新条目完成（或放弃）前一直不 resolve；返回迁移是否仍在进行中。 */
  settled(): Promise<boolean>
  /** 新条目激活后把旧配置写进去。可重复调用，只会执行一次。 */
  start(provider: DshHostSettingsProvider): void
  dispose(): void
}

export interface CreateLegacyMigrationOptions {
  readonly plan: LegacyMigrationPlan
  readonly profileName: string
  readonly stateDirectory: string
  /** 把原始旧配置按当前 schema 校验并补齐默认值。 */
  readonly normalize: (raw: Record<string, unknown>) => CodingNsSettings
  /** 等新条目激活的最长时间。 */
  readonly activationTimeoutMs?: number
  readonly pollMs?: number
  readonly now?: () => Date
}

export function createLegacyMigrationController(options: CreateLegacyMigrationOptions): LegacyMigrationController {
  const { plan } = options
  let fallback: CodingNsSettings | undefined
  if (plan.status === 'pending' && plan.legacyConfig !== undefined) {
    try {
      fallback = options.normalize(plan.legacyConfig)
    } catch (error) {
      debugWarn('codingns4dsh: legacy settings failed validation; migration skipped', { error: errorText(error) })
    }
  }
  let active = fallback !== undefined
  let started = false
  let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let unsubscribe: (() => void) | undefined
  let release: () => void = () => {}
  const done = new Promise<void>((resolve) => { release = resolve })

  const finish = (): void => {
    active = false
    fallback = undefined
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    unsubscribe?.()
    unsubscribe = undefined
    release()
  }
  if (!active) release()

  return {
    plan,
    fallbackSettings: () => (active ? fallback : undefined),
    settled: async () => {
      const wasActive = active
      if (wasActive) await done
      return wasActive
    },
    start(provider) {
      if (started || !active) return
      started = true
      const deadline = Date.now() + (options.activationTimeoutMs ?? 60_000)
      let running = false
      const tryPersist = async (): Promise<void> => {
        if (running || disposed || !active) return
        const descriptor = provider.describe({ redactSecrets: false }).find((item) => item.ns === CODINGNS_CURRENT_SETTINGS_ENTRY_ID)
        if (descriptor === undefined || descriptor.writable === false) {
          if (Date.now() > deadline) {
            debugWarn('codingns4dsh: legacy settings migration timed out waiting for the new entry; keeping fallback for this run')
            finish()
          }
          return
        }
        if (typeof provider.replace !== 'function') { finish(); return }
        running = true
        try {
          await provider.replace(CODINGNS_CURRENT_SETTINGS_ENTRY_ID, plan.legacyConfig!, descriptor.revision)
          await writeLegacyMigrationMarker(options.stateDirectory, options.profileName, 'migrated', options.now)
          debugInfo('codingns4dsh: legacy settings migrated', { from: plan.sourcePath })
        } catch (error) {
          // 写失败不要标记已迁移：下次启动还会再试，本次继续按旧配置生效。
          debugWarn('codingns4dsh: legacy settings migration failed', { error: errorText(error) })
        } finally {
          running = false
          finish()
        }
      }
      unsubscribe = provider.on?.('settings/document-updated', () => { void tryPersist() })
      timer = setInterval(() => { void tryPersist() }, options.pollMs ?? 500)
      timer.unref?.()
      void tryPersist()
    },
    dispose() {
      disposed = true
      finish()
    },
  }
}

let activeController: LegacyMigrationController | undefined

/** 当前进程的迁移控制器；设置读写入口用它判断是否要回退或排队。 */
export function setActiveLegacyMigration(controller: LegacyMigrationController | undefined): void {
  activeController = controller
}

export function getActiveLegacyMigration(): LegacyMigrationController | undefined {
  return activeController
}

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
