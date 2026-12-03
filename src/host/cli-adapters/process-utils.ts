import { execFile, spawn, spawnSync, type ChildProcessByStdio, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process'
import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, join, resolve, win32 } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  environmentValue,
  parseWindowsEnvironmentSnapshot,
  parseWindowsRegQueryOutput,
  windowsCommandEnvironment,
  windowsFallbackCommandDirectories,
  type WindowsEnvironmentSnapshot,
} from './windows-command-environment.js'

/**
 * CodingNS 启动的 CLI 都把 stdout/stderr 接到管道；stdin 是否接管取决于
 * 适配器协议，因此使用可空 stdin 的统一进程句柄，而不是误用
 * ChildProcessWithoutNullStreams。
 */
export type CodingNsChildProcess = ChildProcessByStdio<Writable | null, Readable, Readable>

interface KillableChild {
  readonly pid?: number | undefined
  kill(signal?: number | NodeJS.Signals): boolean
}

/** Windows 的 npm CLI 通常是 .cmd 包装器，必须经由 shell 才能启动。 */
export const WINDOWS = process.platform === 'win32'
export function isWindowsBatchCommand(command: string): boolean {
  return WINDOWS && /\.(?:cmd|bat)$/iu.test(command)
}
export function isWindowsNativeExecutable(command: string): boolean {
  return WINDOWS && isAbsoluteCommand(command) && /\.(?:exe|com)$/iu.test(command)
}
let loginShellPath: string | undefined
let loginShellLookup: Promise<void> | undefined
let windowsEnvironment: WindowsEnvironmentSnapshot | undefined
let windowsEnvironmentLookup: Promise<void> | undefined
let commandEnvironmentRevision = 0
let runningCommands = 0
const commandQueue: Array<() => void> = []
const commandSignals = new AsyncLocalStorage<AbortSignal>()

/** 探测生命周期向下透传，插件停用时取消运行中及排队中的短命令。 */
export function withCommandSignal<T>(signal: AbortSignal, task: () => T): T {
  return commandSignals.run(signal, task)
}

/** 短命令统一异步执行；旧的同步注入点仅用于不启动进程的测试替身。 */
export async function runAsyncCommand(
  run: typeof spawnSync,
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions = {},
  limitConcurrency = true,
): Promise<SpawnSyncReturns<string>> {
  const explicitWindowsShell = WINDOWS && options.shell === true
  if (explicitWindowsShell) {
    await prepareWindowsCommandEnvironment(run)
    options = { ...options, env: commandEnvironment(command, options.env) }
  }
  if (run !== spawnSync) return run(command, args, { ...options, encoding: 'utf8' })
  const signal = commandSignals.getStore()
  signal?.throwIfAborted()
  // 安装探测、模型与额度命令共用两条执行通道，避免首轮并发拉起十几个 CLI。
  if (limitConcurrency) await new Promise<void>((resolve) => {
    const enter = (): void => { runningCommands += 1; resolve() }
    if (runningCommands < 2) enter()
    else commandQueue.push(enter)
  })
  const invocation = options.shell === true ? windowsShellInvocation(command, args) : { command, args }
  return new Promise<SpawnSyncReturns<string>>((resolve) => {
    signal?.throwIfAborted()
    const child = execFile(invocation.command, [...invocation.args], {
      encoding: 'utf8',
      timeout: options.timeout ?? 10_000,
      maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
      killSignal: 'SIGKILL',
      windowsHide: true,
      // /c 字符串已经按 cmd.exe 规则组装，不能再让 libuv 按普通 argv 转义。
      ...(explicitWindowsShell ? { windowsVerbatimArguments: true } : {}),
      ...(signal === undefined ? {} : { signal }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
    }, (error, stdout, stderr) => {
      resolve({
        pid: child.pid ?? 0,
        status: error === null ? 0 : typeof error.code === 'number' ? error.code : null,
        signal: error?.signal ?? null,
        stdout, stderr, output: [null, stdout, stderr],
        ...(error === null ? {} : { error }),
      })
    })
    child.stdin?.end(options.input)
  }).finally(() => { if (limitConcurrency) { runningCommands -= 1; commandQueue.shift()?.() } })
}

/** 已解析的登录 Shell PATH（未解析时回退当前进程 PATH），供无进程的候选目录探测使用。 */
export function resolvedCommandPathEntries(): string {
  // Windows desktop processes need the registry-enriched PATH that where.exe uses.
  // The caller reads this after command resolution has prepared the snapshot.
  if (WINDOWS) return commandEnvironment('magpie').PATH ?? ''
  return loginShellPath ?? process.env.PATH ?? ''
}

/** 手动重新检测时允许重新读取一次登录环境；平时所有 CLI 共享同一次解析。 */
export function invalidateCommandEnvironment(): void {
  commandEnvironmentRevision += 1
  loginShellLookup = undefined
  loginShellPath = undefined
  windowsEnvironmentLookup = undefined
  windowsEnvironment = undefined
}

const WINDOWS_MACHINE_ENV_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
const WINDOWS_USER_ENV_KEY = 'HKCU\\Environment'
const DEFAULT_WINDOWS_PATHEXT = ['.exe', '.com', '.cmd', '.bat'] as const
const SUPPORTED_WINDOWS_EXTENSIONS = new Set<string>(DEFAULT_WINDOWS_PATHEXT)

/** PowerShell 不可用或超时时，用轻量系统工具 reg.exe 读取未展开的机器与用户环境变量。 */
export async function readWindowsEnvironmentViaReg(run: typeof spawnSync = spawnSync): Promise<WindowsEnvironmentSnapshot | undefined> {
  const root = windowsSystemRoot()
  const reg = win32.join(root, 'System32', 'reg.exe')
  const [machineResult, userResult] = await Promise.all([
    runAsyncCommand(run, reg, ['query', WINDOWS_MACHINE_ENV_KEY], { timeout: 3_000 }).catch(() => null),
    runAsyncCommand(run, reg, ['query', WINDOWS_USER_ENV_KEY], { timeout: 3_000 }).catch(() => null),
  ])
  const machine = machineResult?.status === 0 ? parseWindowsRegQueryOutput(machineResult.stdout) : {}
  const user = userResult?.status === 0 ? parseWindowsRegQueryOutput(userResult.stdout) : {}
  if (Object.keys(machine).length === 0 && Object.keys(user).length === 0) return undefined
  return { machine, user }
}

/** 所有 Windows CLI 共用一次只读快照；手动检测使缓存失效，不写注册表或 process.env。 */
export async function prepareWindowsCommandEnvironment(run: typeof spawnSync = spawnSync): Promise<void> {
  if (!WINDOWS) return
  const revision = commandEnvironmentRevision
  windowsEnvironmentLookup ??= (async () => {
    const root = windowsSystemRoot()
    const powershell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // 读取原始 REG_EXPAND_SZ，不能让 PowerShell 先用继承来的旧环境展开 %变量%。
    const script = [
      '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding',
      "function Read-Environment($root, $path) { $values=@{}; $key=$root.OpenSubKey($path); if ($null -ne $key) { try { foreach ($name in $key.GetValueNames()) { $value=$key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($value -is [string]) { $values[$name]=$value } } } finally { $key.Dispose() } }; return $values }",
      "@{machine=(Read-Environment ([Microsoft.Win32.Registry]::LocalMachine) 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment');user=(Read-Environment ([Microsoft.Win32.Registry]::CurrentUser) 'Environment')} | ConvertTo-Json -Compress",
    ].join('; ')
    try {
      // 使用绝对系统路径和固定脚本，即使当前 PATH 不完整也能读取；不加载用户 Profile。
      // PowerShell 冷启动可能超过 3 秒，放宽至 8 秒并在失败/超时时回退 reg.exe。
      const result = await runAsyncCommand(run, powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8_000 })
      let snapshot = result.status === 0 ? parseWindowsEnvironmentSnapshot(result.stdout) : undefined
      if (snapshot === undefined && run === spawnSync) snapshot = await readWindowsEnvironmentViaReg(run)
      if (revision === commandEnvironmentRevision && snapshot !== undefined) windowsEnvironment = snapshot
    } catch {
      if (run === spawnSync) {
        const snapshot = await readWindowsEnvironmentViaReg(run).catch(() => undefined)
        if (revision === commandEnvironmentRevision && snapshot !== undefined) windowsEnvironment = snapshot
      }
    }
  })()
  await windowsEnvironmentLookup
  if (revision !== commandEnvironmentRevision) await prepareWindowsCommandEnvironment(run)
}

/**
 * Windows 的 `.cmd` 入口必须由 cmd.exe 执行，但不能把 argv 直接交给
 * `spawn(..., { shell: true })`：Node 会把数组原样用空格拼接，参数中的空格、
 * 引号和 shell 元字符会在第二次解析时失去边界。这里显式构造唯一的 `/c`
 * 命令字符串，让 Node 只负责传递一个 shell 参数。
 */
export function windowsShellInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comSpec = resolveWindowsComSpec(),
): { readonly command: string; readonly args: readonly string[] } {
  if (platform !== 'win32') return { command, args }
  const commandLine = [command, ...args].map(quoteCmdArgument).join(' ')
  return { command: comSpec.trim() || resolveWindowsComSpec(), args: ['/d', '/s', '/c', `"${commandLine}"`] }
}

function windowsSystemRoot(environment: Readonly<Record<string, string | undefined>> = process.env): string {
  return environmentValue(environment, 'SystemRoot')?.trim()
    || environmentValue(environment, 'WINDIR')?.trim()
    || 'C:\\Windows'
}

function resolveWindowsComSpec(environment: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = environmentValue(environment, 'ComSpec')?.trim()
  if (configured) return configured
  return win32.join(windowsSystemRoot(environment), 'System32', 'cmd.exe')
}

function ensureWindowsPathExt(environment: Record<string, string | undefined>): Record<string, string | undefined> {
  const existing = environmentValue(environment, 'PATHEXT')?.trim()
  if (existing) return environment
  return { ...environment, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
}

/** cmd.exe 的普通 argv 引号；配置值自身保留 TOML 引号，不在注入层提前包裹。 */
function quoteCmdArgument(value: string): string {
  if (value === '') return '""'
  if (/^[A-Za-z0-9_./\\:-]+$/u.test(value)) return value
  return `"${value.replace(/"/gu, '""')}"`
}

/**
 * 桌面应用通常不是从登录终端启动，继承到的 PATH 只有系统目录。
 * 先尝试当前进程的 PATH，失败后再从用户登录 Shell 解析命令位置。
 */
export async function resolveCommandPath(command: string, run: typeof spawnSync = spawnSync): Promise<string | null> {
  if (isAbsoluteCommand(command)) {
    if (run !== spawnSync) return command
    try { await access(command, WINDOWS ? constants.F_OK : constants.X_OK); return command } catch { return null }
  }
  try {
    await prepareWindowsCommandEnvironment(run)
    if (!WINDOWS && run === spawnSync) {
      const revision = commandEnvironmentRevision
      loginShellLookup ??= (async () => {
        const result = await runAsyncCommand(run, process.env.SHELL || '/bin/sh', ['-ilc', 'printf "\\n__CODINGNS_PATH__%s\\n" "$PATH"'], { timeout: 3_000 })
        if (revision !== commandEnvironmentRevision) return
        loginShellPath = result.stdout.match(/(?:^|\n)__CODINGNS_PATH__(.*?)(?:\n|$)/u)?.[1]?.trim() || process.env.PATH || ''
      })()
      await loginShellLookup
      if (revision !== commandEnvironmentRevision) return resolveCommandPath(command, run)
      return resolvePosixCommandPath(command, loginShellPath ?? '')
    }
    const whereEnvironment = WINDOWS ? ensureWindowsPathExt(commandEnvironment(command)) : undefined
    const result = WINDOWS
      ? await runAsyncCommand(run, win32.join(windowsSystemRoot(), 'System32', 'where.exe'), [command], { timeout: 3_000, env: whereEnvironment })
      : await runAsyncCommand(run, process.env.SHELL || '/bin/sh', ['-ilc', 'command -v "$1"; printf "\\n__CODINGNS_PATH__%s\\n" "$PATH"', 'codingns4dsh-command-lookup', command], { timeout: 3_000 })
    if (result.status === 0) {
      const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
      const pathMarker = output.match(/(?:^|\n)__CODINGNS_PATH__(.*?)(?:\n|$)/u)?.[1]?.trim()
      if (pathMarker) loginShellPath = pathMarker
      const lines = output
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      // where 按 PATH 优先级输出；优先可启动的 exe/cmd/bat，跳过 npm 的无后缀 POSIX shim。
      if (WINDOWS) {
        const matched = lines.find((line) => isAbsoluteCommand(line) && /\.(?:exe|com|cmd|bat)$/iu.test(line))
        if (matched !== undefined) return matched
      } else {
        for (const line of lines.reverse()) {
          if (isAbsoluteCommand(line)) return line
        }
      }
    }
    if (WINDOWS && run === spawnSync) {
      return await resolveWindowsCommandPath(command, whereEnvironment ?? commandEnvironment(command))
    }
  } catch {
    if (WINDOWS && run === spawnSync) {
      return await resolveWindowsCommandPath(command, ensureWindowsPathExt(commandEnvironment(command))).catch(() => null)
    }
    // 登录 Shell 不可用时仍按未安装处理。
  }
  return null
}

/** 按 PATH 与常见 Windows 用户安装目录直接查找可执行入口（不启动 cmd/where 子进程）。 */
export async function resolveWindowsCommandPath(
  command: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  options: { readonly includeFallbackDirectories?: boolean; readonly joinPath?: (directory: string, name: string) => string } = {},
): Promise<string | null> {
  const trimmed = command.trim()
  if (trimmed === '') return null
  const joinPath = options.joinPath ?? win32.join
  const hasExplicitExtension = /\.(?:exe|com|cmd|bat)$/iu.test(trimmed)
  const pathext = (environmentValue(environment, 'PATHEXT') ?? '')
    .split(';')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => SUPPORTED_WINDOWS_EXTENSIONS.has(entry))
  const extensions = hasExplicitExtension ? [''] : [...new Set([...pathext, ...DEFAULT_WINDOWS_PATHEXT])]
  const pathEntries = (environmentValue(environment, 'PATH') ?? '')
    .split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, '$1'))
    .filter((entry) => entry.length > 0 && entry !== '.')
  const directories = options.includeFallbackDirectories === false
    ? pathEntries
    : [...pathEntries, ...windowsFallbackCommandDirectories(environment, trimmed, joinPath)]
  const seen = new Set<string>()
  for (const directory of directories) {
    const key = win32.normalize(directory).replace(/[\\/]+$/u, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    for (const extension of extensions) {
      const candidate = joinPath(directory, `${trimmed}${extension}`)
      try {
        await access(candidate, constants.F_OK)
        if ((await stat(candidate)).isFile()) return candidate
      } catch { /* 继续检查下一个候选路径。 */ }
    }
  }
  return null
}

/** Resolve against the exact PATH used for a probe, without loading another shell environment. */
export async function resolvePosixCommandPath(command: string, path: string): Promise<string | null> {
  const candidates = command.includes('/') ? [resolve(command)] : path.split(':').map(directory => resolve(directory, command))
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      if ((await stat(candidate)).isFile()) return candidate
    } catch { /* Continue to the next executable on this PATH. */ }
  }
  return null
}

/** 补充子进程 PATH；显式 base 是完整环境，不回填调用方已删除的登录变量。 */
export function commandEnvironment(command: string, base?: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const environment = base ?? process.env
  if (WINDOWS) return windowsCommandEnvironment(environment, windowsEnvironment, isAbsoluteCommand(command) ? win32.dirname(command) : undefined)
  const currentPath = base?.PATH ?? loginShellPath ?? process.env.PATH ?? ''
  if (!isAbsoluteCommand(command)) return { ...environment, PATH: currentPath }
  const directory = dirname(command)
  const pathEntries = currentPath.split(':').filter((entry) => entry.length > 0)
  if (!pathEntries.includes(directory)) pathEntries.unshift(directory)
  return { ...environment, PATH: pathEntries.join(':') }
}

function isAbsoluteCommand(value: string): boolean {
  return WINDOWS ? /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\') : value.startsWith('/')
}

/**
 * 结束 CLI 进程及其子进程树。
 *
 * Windows 没有 POSIX 进程组信号；仅调用 child.kill() 往往只结束 cmd.exe
 * 包装器，真正的 Node/CLI 子进程仍会占用端口。taskkill /T 是系统自带的
 * 最小进程树清理手段，失败时再回退到 Node 自身的 kill。
 */
export function terminateChildProcess(child: KillableChild, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (WINDOWS && typeof child.pid === 'number' && child.pid > 0) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3_000, stdio: 'ignore' })
      killer.on('error', () => undefined)
      killer.unref()
    } catch {
      // taskkill 不可用时继续尝试 Node 的兼容终止路径。
    }
  }
  try { child.kill(signal) } catch { /* 进程可能已经退出 */ }
}
