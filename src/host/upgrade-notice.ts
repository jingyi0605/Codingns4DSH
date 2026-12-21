/**
 * 过渡版升级提示：告诉还在用旧包名的用户，插件已经改名为 DSH More Agents。
 *
 * 做成右下角的小卡片而不是顶部横幅：这只是升级建议，不能挡住 DSH 自己的界面。
 * 点“知道了”后记在浏览器里，之后不再显示；换浏览器或清缓存才会再出现一次。
 */
import { CURRENT_PACKAGE_NAME, LEGACY_PACKAGE_NAME } from '../shared/contracts/package-identity.js'

/** 浏览器 localStorage 里记录“已关闭”的键名；新增键名，不影响任何既有键。 */
export const UPGRADE_NOTICE_DISMISS_KEY = 'dma.upgrade-notice.dismissed.v1'

export interface UpgradeNotice {
  readonly zh: string
  readonly en: string
  readonly commands: readonly [add: string, remove: string]
}

export function buildUpgradeNotice(profileName: string | undefined): UpgradeNotice {
  const profile = profileName !== undefined && profileName !== '' ? profileName : '<当前配置>'
  return {
    zh: `Codingns4DSH 已改名为 DSH More Agents，npm 包名改为 ${CURRENT_PACKAGE_NAME}。建议退出 DSH 后依次执行下面两条命令再重新启动。你的设置和凭据会自动继承，不会丢失。`,
    en: `Codingns4DSH is now DSH More Agents and the npm package is ${CURRENT_PACKAGE_NAME}. Quit DSH, run the two commands below, then start it again. Your settings and credentials carry over automatically.`,
    commands: [
      `dsh plugin --profile ${profile} add ${CURRENT_PACKAGE_NAME}`,
      `dsh plugin --profile ${profile} remove ${LEGACY_PACKAGE_NAME}`,
    ],
  }
}

/** 网页提示卡片脚本：只用原生 DOM，可关闭，关闭后不再显示。 */
export function createUpgradeNoticeScript(notice: UpgradeNotice): string {
  const payload = JSON.stringify({ zh: notice.zh, en: notice.en, commands: notice.commands, key: UPGRADE_NOTICE_DISMISS_KEY })
    .replace(/</gu, '\\u003c')
  return [
    '(function(){',
    `var n=${payload};`,
    'try{if(localStorage.getItem(n.key)==="1")return}catch(e){}',
    'function show(){',
    'if(document.getElementById("dma-upgrade-notice"))return;',
    'var zh=/^zh/i.test(navigator.language||"");',
    'var card=document.createElement("div");card.id="dma-upgrade-notice";card.setAttribute("role","status");',
    'card.style.cssText="position:fixed;right:16px;bottom:16px;z-index:2147483000;max-width:420px;padding:12px 14px;font:13px/1.5 system-ui,sans-serif;background:#fff;color:#1f1f1f;border:1px solid #d0d5dd;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.12)";',
    'var text=document.createElement("div");text.textContent=zh?n.zh:n.en;card.appendChild(text);',
    'n.commands.forEach(function(c){var code=document.createElement("code");code.textContent=c;code.style.cssText="display:block;margin-top:6px;padding:4px 6px;background:#f4f5f7;border-radius:4px;user-select:all;overflow-wrap:anywhere";card.appendChild(code)});',
    'var ok=document.createElement("button");ok.type="button";ok.textContent=zh?"知道了":"Got it";',
    'ok.style.cssText="margin-top:8px;padding:3px 12px;font:inherit;cursor:pointer;border:1px solid #d0d5dd;border-radius:6px;background:#fff";',
    'ok.addEventListener("click",function(){try{localStorage.setItem(n.key,"1")}catch(e){}if(card.parentNode)card.parentNode.removeChild(card)});',
    'card.appendChild(ok);document.body.appendChild(card)}',
    'if(document.body)show();else document.addEventListener("DOMContentLoaded",show)',
    '})()',
  ].join('')
}
