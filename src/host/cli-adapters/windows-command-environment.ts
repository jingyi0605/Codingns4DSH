import { win32 } from 'node:path'

type Environment = Readonly<Record<string, string | undefined>>

/** 注册表快照仅用于补充 PATH；绝不覆盖 Host 的登录票据或应用专用变量。 */
export interface WindowsEnvironmentSnapshot {
  readonly machine: Environment
  readonly user: Environment
}

export function environmentValue(environment: Environment, name: string): string | undefined {
  return Object.entries(environment).reverse().find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
}

/** 保持调用方 PATH 的优先级，补上注册表新增目录，并统一 Windows 大小写别名。 */
export function windowsCommandEnvironment(base: Environment, snapshot?: WindowsEnvironmentSnapshot, directory?: string): Record<string, string | undefined> {
  const variables = new Map<string, string>()
  for (const source of [snapshot?.machine, snapshot?.user, base]) {
    for (const [key, value] of Object.entries(source ?? {})) if (value !== undefined) variables.set(key.toLowerCase(), value)
  }
  if (!variables.has('localappdata')) {
    const userProfile = variables.get('userprofile')?.trim()
    if (userProfile) variables.set('localappdata', win32.join(userProfile, 'AppData', 'Local'))
  }
  const expand = (value: string): string => {
    // 环境变量可以引用其他变量；忽略对 PATH 自身的自引用，有环或未知变量时保留原值。
    for (let count = 0; count < 10; count++) {
      const next = value.replace(/%([^%]+)%/gu, (match, key: string) => {
        const lower = key.toLowerCase()
        if (lower === 'path') return match
        return variables.get(lower) ?? match
      })
      if (next === value) break
      value = next
    }
    return value
  }
  const paths = [environmentValue(base, 'PATH'), environmentValue(snapshot?.machine ?? {}, 'PATH'), environmentValue(snapshot?.user ?? {}, 'PATH')]
  const entries = paths.flatMap((path) => expand(path ?? '').split(';')).map((path) => path.trim().replace(/^"(.*)"$/u, '$1')).filter(Boolean)
  const identity = (path: string): string => win32.normalize(path).replace(/[\\/]+$/u, '').toLowerCase()
  if (directory !== undefined && !entries.some((entry) => identity(entry) === identity(directory))) entries.unshift(directory)
  const seen = new Set<string>()
  const unique = entries.filter((entry) => {
    const key = identity(entry)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const environment = Object.fromEntries(Object.entries(base).filter(([key]) => key.toLowerCase() !== 'path'))
  return { ...environment, PATH: unique.join(';') }
}

/** 解析 `reg.exe query` 输出的 REG_SZ / REG_EXPAND_SZ 字符串键值，保留未展开的 %变量%。 */
export function parseWindowsRegQueryOutput(text: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const rawLine of text.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const match = rawLine.match(/^\s+(.+?)\s{2,}(REG_(?:EXPAND_)?SZ)\s{2,}(.*)$/u)
    if (match === null) continue
    const name = match[1]?.trim()
    const value = match[3]
    if (name && name !== '(Default)' && value !== undefined) values[name] = value
  }
  return values
}

/**
 * Windows 常见用户级 CLI 安装目录（仅在 where.exe 与 PATH 扫描未命中时兜底）。
 * 覆盖 %LOCALAPPDATA%\<cmd>\bin（如 agy、codebuddy）以及常见用户包管理器目录。
 */
export function windowsFallbackCommandDirectories(
  environment: Environment,
  command: string,
  joinPath: (...segments: string[]) => string = win32.join,
): readonly string[] {
  const userProfile = environmentValue(environment, 'USERPROFILE')?.trim()
  const localAppData = environmentValue(environment, 'LOCALAPPDATA')?.trim()
    || (userProfile ? joinPath(userProfile, 'AppData', 'Local') : undefined)
  const appData = environmentValue(environment, 'APPDATA')?.trim()
    || (userProfile ? joinPath(userProfile, 'AppData', 'Roaming') : undefined)
  const rawName = command.trim().replace(/\.(?:exe|com|cmd|bat)$/iu, '')
  const simpleName = rawName.length > 0 && !/[\\/:*?"<>|]/u.test(rawName) && rawName !== '.' && rawName !== '..' ? rawName : undefined
  const candidates: string[] = []
  if (localAppData) {
    if (simpleName !== undefined) {
      candidates.push(
        joinPath(localAppData, simpleName, 'bin'),
        joinPath(localAppData, 'Programs', simpleName),
        joinPath(localAppData, 'Programs', simpleName, 'bin'),
      )
    }
    candidates.push(
      joinPath(localAppData, 'pnpm'),
      joinPath(localAppData, 'Volta', 'bin'),
      joinPath(localAppData, 'Microsoft', 'WinGet', 'Links'),
    )
  }
  if (appData) {
    candidates.push(joinPath(appData, 'npm'), joinPath(appData, 'pnpm'))
  }
  if (userProfile) {
    candidates.push(
      joinPath(userProfile, '.local', 'bin'),
      joinPath(userProfile, '.bun', 'bin'),
      joinPath(userProfile, '.cargo', 'bin'),
      joinPath(userProfile, 'scoop', 'shims'),
    )
  }
  const seen = new Set<string>()
  return candidates.filter((entry) => {
    const key = win32.normalize(entry).replace(/[\\/]+$/u, '').toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function parseWindowsEnvironmentSnapshot(text: string): WindowsEnvironmentSnapshot | undefined {
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/u, '').trim())
    if (value === null || typeof value !== 'object') return undefined
    const record = value as Record<string, unknown>
    const read = (input: unknown): Record<string, string> => input !== null && typeof input === 'object'
      ? Object.fromEntries(Object.entries(input).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {}
    return { machine: read(record.machine), user: read(record.user) }
  } catch { return undefined }
}
