/**
 * 新旧包同时启用时的兜底防呆。
 *
 * 第一层防呆在 `dsh.bundle.patch`：新包安装时直接把旧包的条目停用。
 * 但补丁只能停用"已经在 Bundle 里排在它前面"的条目；如果新包排在旧包之前加载，
 * 停用补丁落空，两个包会同时注册同一批路由、Typert 和 RPC，DSH 直接崩溃。
 *
 * 所以新包 Host 启动时再自查一次：发现旧包仍处于启用状态，就一个服务都不注册，
 * 只在网页顶部放一条说明，告诉用户怎么卸载旧包。设置、凭据都不会因此丢失。
 */
import type { Context } from '@deepseek-ai/cordis'
import { CURRENT_PACKAGE_NAME, LEGACY_PACKAGE_NAME, PACKAGE_CONFLICT_GLOBAL } from '../shared/contracts/package-identity.js'

export { CURRENT_PACKAGE_NAME, LEGACY_PACKAGE_NAME, PACKAGE_CONFLICT_GLOBAL }

interface LoaderEntryLike {
  readonly options?: { readonly id?: unknown; readonly name?: unknown; readonly disabled?: unknown }
}

export interface PackageConflict {
  /** 仍然启用着的"另一个包"的名字。 */
  readonly otherPackage: string
  readonly entryId: string | undefined
}

/**
 * 在 DSH Loader 里查找仍然启用的另一个包。
 * `selfPackage` 是当前正在运行的包名；返回 undefined 表示没有冲突（或 Loader 不可读，无法判断）。
 */
export function detectPackageConflict(
  loader: { entries?: () => Iterable<LoaderEntryLike> } | undefined,
  selfPackage: string,
): PackageConflict | undefined {
  if (typeof loader?.entries !== 'function') return undefined
  const other = selfPackage === CURRENT_PACKAGE_NAME ? LEGACY_PACKAGE_NAME : CURRENT_PACKAGE_NAME
  let entries: Iterable<LoaderEntryLike>
  try { entries = loader.entries() } catch { return undefined }
  for (const entry of entries) {
    const options = entry.options
    if (options?.name !== other) continue
    if (options.disabled === true) continue
    return { otherPackage: other, entryId: typeof options.id === 'string' ? options.id : undefined }
  }
  return undefined
}

/** 读取 Loader；DSH 版本或启动阶段不同可能读不到，读不到就当没有冲突。 */
export function readLoader(ctx: Context): { entries?: () => Iterable<LoaderEntryLike> } | undefined {
  try {
    return ctx.get('loader') as { entries?: () => Iterable<LoaderEntryLike> } | undefined
  } catch {
    return undefined
  }
}

export interface ConflictNotice {
  readonly zh: string
  readonly en: string
  readonly command: string
}

/** 给用户看的提示。命令里的配置名取当前 Profile，取不到时用占位符。 */
export function buildConflictNotice(profileName: string | undefined, conflict: PackageConflict): ConflictNotice {
  const profile = profileName !== undefined && profileName !== '' ? profileName : '<当前配置>'
  const command = `dsh plugin --profile ${profile} remove ${LEGACY_PACKAGE_NAME}`
  const legacyIsOther = conflict.otherPackage === LEGACY_PACKAGE_NAME
  return {
    command,
    zh: legacyIsOther
      ? `检测到旧版插件 ${LEGACY_PACKAGE_NAME} 仍在运行。为避免两个版本冲突，DSH More Agents 已暂停加载。请先退出 DSH，在终端执行下面的命令，再重新启动。你的设置和凭据都会保留，不会丢失。`
      : `检测到新版插件 ${CURRENT_PACKAGE_NAME} 已安装，旧版 ${LEGACY_PACKAGE_NAME} 已暂停加载。请先退出 DSH，在终端执行下面的命令卸载旧版，再重新启动。你的设置和凭据都会保留，不会丢失。`,
    en: legacyIsOther
      ? `The old plugin ${LEGACY_PACKAGE_NAME} is still running, so DSH More Agents has paused loading to avoid a conflict. Quit DSH, run the command below, then start it again. Your settings and credentials are kept.`
      : `The new plugin ${CURRENT_PACKAGE_NAME} is installed, so the old ${LEGACY_PACKAGE_NAME} has paused loading. Quit DSH, run the command below to remove the old one, then start it again. Your settings and credentials are kept.`,
  }
}

/** 网页顶部提示条脚本：只用原生 DOM，不依赖任何插件资源。 */
export function createConflictBannerScript(notice: ConflictNotice): string {
  const payload = JSON.stringify({ zh: notice.zh, en: notice.en, command: notice.command })
    // 防止内容里的 `</script>` 提前结束脚本标签。
    .replace(/</gu, '\\u003c')
  return [
    '(function(){',
    `globalThis.${PACKAGE_CONFLICT_GLOBAL}=true;`,
    `var n=${payload};`,
    'function show(){',
    'if(document.getElementById("dma-package-conflict"))return;',
    'var zh=/^zh/i.test(navigator.language||"");',
    'var bar=document.createElement("div");bar.id="dma-package-conflict";bar.setAttribute("role","alert");',
    'bar.style.cssText="position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:12px 16px;font:14px/1.5 system-ui,sans-serif;background:#fff8e6;color:#1f1f1f;border-bottom:1px solid #e0c36a";',
    'var text=document.createElement("div");text.textContent=zh?n.zh:n.en;',
    'var code=document.createElement("code");code.textContent=n.command;code.style.cssText="display:block;margin-top:6px;padding:6px 8px;background:#fff;border:1px solid #e0c36a;border-radius:4px;user-select:all;overflow-wrap:anywhere";',
    'bar.appendChild(text);bar.appendChild(code);document.body.appendChild(bar)}',
    'if(document.body)show();else document.addEventListener("DOMContentLoaded",show)',
    '})()',
  ].join('')
}

/**
 * 检测到冲突时：往网页启动页追加提示条脚本，同时在日志里留下说明。
 * 只做这一件事；调用方随后必须直接返回，不能再注册任何路由、Typert、RPC 或界面服务。
 */
export function installPackageConflictNotice(ctx: Context, conflict: PackageConflict, profileName: string | undefined): ConflictNotice {
  const notice = buildConflictNotice(profileName, conflict)
  console.error(`DSH More Agents: ${notice.en}\n${notice.zh}\n  ${notice.command}`)
  ctx.inject(['webServer'], (webCtx) => {
    const emitter = webCtx as unknown as { on(name: string, listener: (table: unknown[]) => void): unknown }
    emitter.on('webserver/index-inject', (table) => {
      try { table.push({ kind: 'script', placement: 'head', text: createConflictBannerScript(notice) }) } catch { /* 提示失败不能影响首页 */ }
    })
  })
  return notice
}
