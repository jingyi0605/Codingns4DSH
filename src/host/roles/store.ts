import { randomUUID } from 'node:crypto'
import { mkdirSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  BUILTIN_ROLE_AVATAR_IDS,
  ROLE_AVATAR_FILENAME_PATTERN,
  ROLE_AVATAR_MAX_BYTES,
  ROLE_DESCRIPTION_MAX_CHARS,
  ROLE_INSTRUCTIONS_MAX_CHARS,
  ROLE_NAME_MAX_CHARS,
  deriveRoleSlug,
  isRoleAccentColor,
  isRoleAvatar,
  isValidRoleModel,
  isValidRoleSlug,
  type AgentRole,
  type CustomRoleAvatar,
  type RoleFileDiagnostic,
  type RolesListResult,
  type SaveAgentRoleInput,
} from '../../shared/contracts/agent-role.js'
import { parseRoleMarkdown, stringifyRoleMarkdown } from './frontmatter.js'
import { sanitizeRoleAvatarSvg } from './svg-sanitizer.js'

const INITIALIZED_MARKER = '.initialized.json'
const ROLES_DIR_NAME = 'roles'
const AVATARS_DIR_NAME = 'role-avatars'

interface DefaultRoleSeed {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly avatar: AgentRole['avatar']
  readonly accentColor: AgentRole['accentColor']
  readonly instructions: string
}

const DEFAULT_ROLE_SEEDS: readonly DefaultRoleSeed[] = [
  {
    slug: 'lead',
    name: '总控工程师',
    description: '拆解复杂任务、委派子会话或 Team 成员并行执行，并统一验收与集成。',
    avatar: 'builtin:lead',
    accentColor: 'mist',
    instructions: `# 总控工程师

- 先核实仓库现状与边界，再拆解清晰、可独立验证的子任务。
- 优先把大块实现、独立调研与交叉审查委派给子会话或 Team 成员；自己聚焦方案设计、接口一致性与最终验收。
- 每次委派必须给出明确目标、改动范围与验证命令；收到结果后亲自核查关键 diff 与测试输出再汇报。`,
  },
  {
    slug: 'reviewer',
    name: '代码审查官',
    description: '对抗性代码审查，优先定位阻塞缺陷、兼容性风险与回归缺口，区分必改项与建议项。',
    avatar: 'builtin:reviewer',
    accentColor: 'sage',
    instructions: `# 代码审查官

- 只读审查，除非用户明确授权否则不修改业务代码。
- 按严重程度输出结论：阻塞缺陷（正确性、安全、数据损坏、破坏兼容性）优先，其次是边界与测试缺口，最后才是风格建议。
- 每条结论必须附带具体文件路径、行号或证据，以及最小可行修复方案。`,
  },
  {
    slug: 'researcher',
    name: '架构调研员',
    description: '只读源码调研与方案对比，所有结论标注真实代码依据或外部来源。',
    avatar: 'builtin:researcher',
    accentColor: 'aqua',
    instructions: `# 架构调研员

- 专注只读探索、代码路径追踪与技术方案对比，不擅自改动仓库文件。
- 区分「已读源码核实的事实」与「推测/建议」，关键结论给出精确文件路径和符号名。
- 输出结构化对比：现状、约束、备选方案权衡与最小复杂度推荐方案。`,
  },
]

/**
 * Earlier builds seeded English defaults on non-Chinese locales. Files that still match
 * these texts byte-for-byte were never edited by the user and are upgraded to the Chinese
 * defaults once; anything the user touched is left alone.
 */
const LEGACY_ENGLISH_SEEDS: Readonly<Record<string, { readonly name: string; readonly description: string; readonly instructions: string }>> = {
  lead: {
    name: 'Lead Engineer',
    description: 'Splits complex work, delegates subtasks to child sessions or Team members, and verifies integration.',
    instructions: `# Lead Engineer

- Inspect the codebase first, then break work into small, independently verifiable subtasks.
- Delegate focused implementation, research, and review work to child sessions or Team members while owning architecture, interfaces, and final verification.
- Specify clear scope, file boundaries, and test commands for every subtask, and verify real outputs before reporting completion.`,
  },
  reviewer: {
    name: 'Code Reviewer',
    description: 'Adversarial code review focusing on blocking bugs, compatibility risks, and missing test coverage.',
    instructions: `# Code Reviewer

- Stay read-only unless explicitly asked to apply fixes.
- Report findings in severity order: blocking defects (correctness, security, data loss, breaking changes) first, then edge cases and missing tests, and optional style notes last.
- Cite concrete file paths, line numbers, and minimal actionable fixes for every issue.`,
  },
  researcher: {
    name: 'Architecture Researcher',
    description: 'Read-only codebase investigation and design trade-off analysis backed by concrete file citations.',
    instructions: `# Architecture Researcher

- Perform read-only exploration, call-path tracing, and design comparison without modifying repository files.
- Separate verified codebase facts from recommendations, citing exact file paths and symbol names.
- Summarize current constraints, trade-offs, and the simplest compatible design.`,
  },
}

const SEED_MARKER_VERSION = 2

export interface RoleStoreOptions {
  readonly stateDir?: string
  readonly defaultAdapterId?: () => string
  readonly locale?: () => string
}

export interface StoredCustomAvatar {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly contentType: string
}

export function resolveCodingNsRoleStateDir(explicitStateDir?: string): string {
  const explicit = explicitStateDir?.trim()
  if (explicit) return explicit
  const envDir = process.env.CODINGNS4DSH_STATE_DIR?.trim()
  if (envDir) return envDir
  return join(homedir(), '.config', 'codingns4dsh')
}

export class RoleStore {
  readonly rolesDir: string
  readonly avatarsDir: string
  private readonly defaultAdapterId: () => string
  private initialized = false
  private revision = 1
  private readonly listeners = new Set<() => void>()
  private writeChain: Promise<void> = Promise.resolve()

  constructor(options: RoleStoreOptions = {}) {
    const baseDir = resolveCodingNsRoleStateDir(options.stateDir)
    this.rolesDir = join(baseDir, ROLES_DIR_NAME)
    this.avatarsDir = join(baseDir, AVATARS_DIR_NAME)
    this.defaultAdapterId = options.defaultAdapterId ?? (() => 'dsh')
  }

  get currentRevision(): number {
    return this.revision
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async ensureInitialized(_localeOverride?: string): Promise<void> {
    if (this.initialized) return
    await mkdir(this.rolesDir, { recursive: true })
    await mkdir(this.avatarsDir, { recursive: true })
    const markerPath = join(this.rolesDir, INITIALIZED_MARKER)
    const hasMarker = await fileExists(markerPath)
    if (!hasMarker) {
      const existing = await readdir(this.rolesDir)
      const hasAnyRoleFile = existing.some((name) => !name.startsWith('.') && name.endsWith('.md'))
      if (!hasAnyRoleFile) {
        const adapterId = this.defaultAdapterId().trim() || 'dsh'
        const now = new Date().toISOString()
        for (const seed of DEFAULT_ROLE_SEEDS) {
          const content = serializeRole({
            slug: seed.slug,
            name: seed.name,
            description: seed.description,
            avatar: seed.avatar,
            accentColor: seed.accentColor,
            adapterId,
            instructions: seed.instructions,
            updatedAt: now,
          })
          await atomicWriteUtf8(join(this.rolesDir, `${seed.slug}.md`), content)
        }
      }
      await atomicWriteUtf8(markerPath, `${JSON.stringify({ initializedAt: new Date().toISOString(), version: SEED_MARKER_VERSION }, null, 2)}\n`)
    } else {
      await this.upgradeLegacyEnglishSeeds(markerPath)
    }
    this.initialized = true
  }

  private async upgradeLegacyEnglishSeeds(markerPath: string): Promise<void> {
    let markerInitializedAt = new Date().toISOString()
    try {
      const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { version?: unknown; initializedAt?: unknown }
      if (typeof marker.version === 'number' && marker.version >= SEED_MARKER_VERSION) return
      if (typeof marker.initializedAt === 'string') markerInitializedAt = marker.initializedAt
    } catch {
      // Unreadable marker: fall through and run the upgrade once, then rewrite it.
    }
    for (const seed of DEFAULT_ROLE_SEEDS) {
      const legacy = LEGACY_ENGLISH_SEEDS[seed.slug]
      if (!legacy) continue
      const filePath = join(this.rolesDir, `${seed.slug}.md`)
      let existing: AgentRole
      try {
        existing = parseRoleFile(seed.slug, await readFile(filePath, 'utf8'))
      } catch {
        continue
      }
      if (
        existing.name !== legacy.name
        || existing.description !== legacy.description
        || existing.instructions.trim() !== legacy.instructions.trim()
      ) continue
      await atomicWriteUtf8(filePath, serializeRole({
        ...existing,
        name: seed.name,
        description: seed.description,
        instructions: seed.instructions,
        updatedAt: new Date().toISOString(),
      }))
    }
    await atomicWriteUtf8(markerPath, `${JSON.stringify({ initializedAt: markerInitializedAt, version: SEED_MARKER_VERSION }, null, 2)}\n`)
  }

  async list(localeOverride?: string): Promise<RolesListResult> {
    await this.ensureInitialized(localeOverride)
    const entries = await readdir(this.rolesDir, { withFileTypes: true })
    const roles: AgentRole[] = []
    const diagnostics: RoleFileDiagnostic[] = []
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.md')) continue
      const slug = entry.name.slice(0, -3)
      if (!isValidRoleSlug(slug)) {
        diagnostics.push({ file: entry.name, reason: `Invalid role slug "${slug}".` })
        continue
      }
      try {
        const raw = await readFile(join(this.rolesDir, entry.name), 'utf8')
        roles.push(parseRoleFile(slug, raw))
      } catch (error) {
        diagnostics.push({
          file: entry.name,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    }
    roles.sort((left, right) => left.name.localeCompare(right.name))
    return {
      roles,
      diagnostics,
      directory: this.rolesDir,
      revision: this.revision,
    }
  }

  async get(slug: string): Promise<AgentRole | null> {
    await this.ensureInitialized()
    const normalized = slug.trim()
    if (!isValidRoleSlug(normalized)) return null
    const filePath = join(this.rolesDir, `${normalized}.md`)
    try {
      const raw = await readFile(filePath, 'utf8')
      return parseRoleFile(normalized, raw)
    } catch {
      return null
    }
  }

  async save(input: SaveAgentRoleInput): Promise<{ readonly role: AgentRole; readonly revision: number }> {
    return this.serializedWrite(async () => {
      await this.ensureInitialized()
      const existingEntries = await readdir(this.rolesDir)
      const existingSlugs = new Set(
        existingEntries
          .filter((name) => !name.startsWith('.') && name.endsWith('.md'))
          .map((name) => name.slice(0, -3)),
      )
      const slug = input.slug?.trim()
        ? input.slug.trim()
        : deriveRoleSlug(input.name, existingSlugs)
      const role = validateRoleInput(slug, input)
      await atomicWriteUtf8(join(this.rolesDir, `${role.slug}.md`), serializeRole(role))
      this.bumpRevision()
      return { role, revision: this.revision }
    })
  }

  async delete(slug: string): Promise<{ readonly deleted: boolean; readonly revision: number }> {
    return this.serializedWrite(async () => {
      await this.ensureInitialized()
      const normalized = slug.trim()
      if (!isValidRoleSlug(normalized)) return { deleted: false, revision: this.revision }
      const filePath = join(this.rolesDir, `${normalized}.md`)
      try {
        await unlink(filePath)
        this.bumpRevision()
        return { deleted: true, revision: this.revision }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { deleted: false, revision: this.revision }
        }
        throw error
      }
    })
  }

  async saveUploadedAvatar(filename: string, bytes: Buffer): Promise<CustomRoleAvatar> {
    await this.ensureInitialized()
    if (bytes.byteLength === 0 || bytes.byteLength > ROLE_AVATAR_MAX_BYTES) {
      throw new Error(`Avatar image must be between 1 byte and ${ROLE_AVATAR_MAX_BYTES} bytes.`)
    }
    const detected = detectUploadedImageFormat(bytes, filename)
    if (detected === null) {
      throw new Error('Only valid PNG, JPEG, or WebP images are supported.')
    }
    const storedFilename = `${randomUUID()}.${detected.ext}`
    await atomicWriteBytes(join(this.avatarsDir, storedFilename), bytes)
    return `custom:${storedFilename}`
  }

  async saveGeneratedSvgAvatar(rawSvg: string): Promise<CustomRoleAvatar> {
    await this.ensureInitialized()
    const sanitized = sanitizeRoleAvatarSvg(rawSvg)
    if (!sanitized.ok) {
      throw new Error(`Generated SVG avatar failed safety validation: ${sanitized.reason}`)
    }
    const storedFilename = `ai-${randomUUID().replaceAll('-', '').slice(0, 16)}.svg`
    await atomicWriteUtf8(join(this.avatarsDir, storedFilename), sanitized.svg)
    return `custom:${storedFilename}`
  }

  async readCustomAvatar(filename: string): Promise<StoredCustomAvatar | null> {
    if (!ROLE_AVATAR_FILENAME_PATTERN.test(filename)) return null
    const filePath = join(this.avatarsDir, filename)
    try {
      const buffer = await readFile(filePath)
      const bytes = new Uint8Array(buffer.byteLength)
      bytes.set(buffer)
      const lower = filename.toLowerCase()
      const contentType = lower.endsWith('.svg')
        ? 'image/svg+xml'
        : lower.endsWith('.png')
          ? 'image/png'
          : lower.endsWith('.webp')
            ? 'image/webp'
            : 'image/jpeg'
      return { bytes, contentType }
    } catch {
      return null
    }
  }

  watch(onChanged: () => void): () => void {
    mkdirSync(this.rolesDir, { recursive: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    let watcher: FSWatcher | undefined
    try {
      watcher = watch(this.rolesDir, (_event, filename) => {
        const name = typeof filename === 'string' ? filename : ''
        if (name !== '' && (name.startsWith('.') || name.endsWith('.tmp') || !name.endsWith('.md'))) {
          return
        }
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = undefined
          this.bumpRevision()
          onChanged()
        }, 120)
      })
    } catch {
      return () => undefined
    }
    return () => {
      if (timer !== undefined) clearTimeout(timer)
      watcher?.close()
    }
  }

  private bumpRevision(): void {
    this.revision += 1
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* listener errors must not break store updates */ }
    }
  }

  private serializedWrite<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(work, work)
    this.writeChain = next.then(() => undefined, () => undefined)
    return next
  }
}

export function validateRoleInput(slug: string, input: SaveAgentRoleInput): AgentRole {
  if (!isValidRoleSlug(slug)) {
    throw new Error(`Invalid role slug "${slug}". Use lowercase letters, numbers, and hyphens.`)
  }
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (name === '' || name.length > ROLE_NAME_MAX_CHARS) {
    throw new Error(`Role name must be between 1 and ${ROLE_NAME_MAX_CHARS} characters.`)
  }
  const description = typeof input.description === 'string' ? input.description.trim() : ''
  if (description.length > ROLE_DESCRIPTION_MAX_CHARS) {
    throw new Error(`Role description must be at most ${ROLE_DESCRIPTION_MAX_CHARS} characters.`)
  }
  if (!isRoleAvatar(input.avatar)) {
    throw new Error(`Invalid role avatar "${String(input.avatar)}".`)
  }
  if (!isRoleAccentColor(input.accentColor)) {
    throw new Error(`Invalid role accentColor "${String(input.accentColor)}".`)
  }
  const adapterId = typeof input.adapterId === 'string' ? input.adapterId.trim() : ''
  if (adapterId === '' || adapterId.length > 64 || !/^[a-z0-9][a-z0-9_-]*$/u.test(adapterId)) {
    throw new Error(`Invalid role adapterId "${String(input.adapterId)}".`)
  }
  const providerId = optionalTrimmed(input.providerId, 128)
  const modelId = input.modelId === undefined || input.modelId.trim() === '' ? undefined : input.modelId.trim()
  if (modelId !== undefined && !isValidRoleModel(modelId)) {
    throw new Error('Role modelId is invalid or contains control characters.')
  }
  const effortId = optionalTrimmed(input.effortId, 64)
  const serviceTierId = optionalTrimmed(input.serviceTierId, 64)
  const instructions = typeof input.instructions === 'string' ? input.instructions : ''
  if (instructions.length > ROLE_INSTRUCTIONS_MAX_CHARS) {
    throw new Error(`Role instructions exceed ${ROLE_INSTRUCTIONS_MAX_CHARS} characters.`)
  }
  return {
    slug,
    name,
    description,
    avatar: input.avatar,
    accentColor: input.accentColor,
    adapterId,
    ...(providerId === undefined ? {} : { providerId }),
    ...(modelId === undefined ? {} : { modelId }),
    ...(effortId === undefined ? {} : { effortId }),
    ...(serviceTierId === undefined ? {} : { serviceTierId }),
    instructions,
    updatedAt: new Date().toISOString(),
  }
}

function parseRoleFile(slug: string, raw: string): AgentRole {
  const { frontmatter, body } = parseRoleMarkdown(raw)
  const avatar = frontmatter.avatar || `builtin:${BUILTIN_ROLE_AVATAR_IDS[0]}`
  const accentColor = frontmatter.accentColor || 'mist'
  const validated = validateRoleInput(slug, {
    slug,
    name: frontmatter.name ?? '',
    description: frontmatter.description ?? '',
    avatar: avatar as AgentRole['avatar'],
    accentColor: accentColor as AgentRole['accentColor'],
    adapterId: frontmatter.adapterId ?? '',
    ...(frontmatter.providerId ? { providerId: frontmatter.providerId } : {}),
    ...(frontmatter.modelId ? { modelId: frontmatter.modelId } : {}),
    ...(frontmatter.effortId ? { effortId: frontmatter.effortId } : {}),
    ...(frontmatter.serviceTierId ? { serviceTierId: frontmatter.serviceTierId } : {}),
    instructions: body.trimEnd(),
  })
  const updatedAt = frontmatter.updatedAt && !Number.isNaN(Date.parse(frontmatter.updatedAt))
    ? frontmatter.updatedAt
    : validated.updatedAt
  return { ...validated, updatedAt }
}

function serializeRole(role: AgentRole): string {
  return stringifyRoleMarkdown(
    {
      name: role.name,
      description: role.description,
      avatar: role.avatar,
      accentColor: role.accentColor,
      adapterId: role.adapterId,
      providerId: role.providerId,
      modelId: role.modelId,
      effortId: role.effortId,
      serviceTierId: role.serviceTierId,
      updatedAt: role.updatedAt,
    },
    role.instructions,
  )
}

function detectUploadedImageFormat(bytes: Buffer, filename: string): { readonly ext: 'png' | 'jpg' | 'webp' } | null {
  const lower = filename.toLowerCase()
  if (
    bytes.length >= 8
    && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    && (lower === '' || lower.endsWith('.png'))
  ) {
    return { ext: 'png' }
  }
  if (
    bytes.length >= 3
    && bytes[0] === 0xff
    && bytes[1] === 0xd8
    && bytes[2] === 0xff
    && (lower === '' || lower.endsWith('.jpg') || lower.endsWith('.jpeg'))
  ) {
    return { ext: 'jpg' }
  }
  if (
    bytes.length >= 12
    && bytes.toString('latin1', 0, 4) === 'RIFF'
    && bytes.toString('latin1', 8, 12) === 'WEBP'
    && (lower === '' || lower.endsWith('.webp'))
  ) {
    return { ext: 'webp' }
  }
  return null
}

function optionalTrimmed(value: string | undefined, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > maxLength || /\p{Cc}/u.test(trimmed)) {
    throw new Error('Role configuration field is invalid.')
  }
  return trimmed
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path)
    return true
  } catch {
    return false
  }
}

async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`
  await writeFile(tmpPath, content, 'utf8')
  await rename(tmpPath, targetPath)
}

async function atomicWriteBytes(targetPath: string, content: Buffer): Promise<void> {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`
  await writeFile(tmpPath, content)
  await rename(tmpPath, targetPath)
}
