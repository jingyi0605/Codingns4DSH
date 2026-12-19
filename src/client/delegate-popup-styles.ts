/**
 * `#` 委派弹层（选 Agent → 选模型和思考强度）的样式表。
 *
 * 几何和配色对齐 DSH 自带的菜单与分段控件（dsh-client-ui-primitives）：
 * - 菜单面板：`radius-lg` 圆角、`elevation-prominent` 阴影、不画描边、内边距 4px。
 * - 菜单行：最小高 34px、`radius-md` 圆角、13px / 20px 字，悬停只换 `interactive-bg-hover` 底色。
 * - 搜索框：32px 高、`radius-md`、0.5px `border-l4` 描边，聚焦时只把描边换成品牌色。
 * - 思考强度：`interactive-bg-hover` 轨道 + `bg-layer-1` 选中块，和 DSH 的分段控件一致。
 *
 * 悬停、聚焦这些状态内联样式写不出来，所以放在样式表里。
 */

export const DELEGATE_POPUP_STYLE_ID = 'codingns4dsh-delegate-popup-style'

const business = 'var(--dsw-alias-state-business-primary,#4176e6)'
const hairline = 'var(--dsh-hairline-width,0.5px)'
const hover = 'var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))'
const active = 'var(--dsw-alias-interactive-bg-active,rgba(38,49,72,.1))'
const labelPrimary = 'var(--dsw-alias-label-primary,CanvasText)'
const labelSecondary = 'var(--dsw-alias-label-secondary,GrayText)'
const labelTertiary = 'var(--dsw-alias-label-tertiary,GrayText)'
const moduleFill = 'var(--dsw-alias-bg-module-platform,rgba(127,127,127,.08))'
const layer1 = 'var(--dsw-alias-bg-layer-1,Canvas)'
const layer3 = 'var(--dsw-alias-bg-layer-3,Canvas)'
const borderL4 = 'var(--dsw-alias-border-l4,rgba(0,0,0,.16))'
const radiusSm = 'var(--dsw-radius-sm,8px)'
const radiusMd = 'var(--dsw-radius-md,12px)'
const radiusLg = 'var(--dsw-radius-lg,16px)'
const focusRing = `var(--dsw-focus-ring-width,2px) solid ${business}`

export const DELEGATE_POPUP_CSS = [
  // ── 面板 ───────────────────────────────────────────────
  `.codingns-dlg-popup{box-sizing:border-box;padding:4px;border:0;border-radius:${radiusLg};background:${layer3};box-shadow:var(--dsw-elevation-prominent,0 10px 30px rgba(0,0,0,.18));color:${labelPrimary};font:13px/20px var(--dsw-font,system-ui,sans-serif);scrollbar-width:thin}`,

  // ── 顶部：返回按钮 + 标题 + 搜索框。列表很长时固定在顶部，随时能返回或搜索 ──
  `.codingns-dlg-top{position:sticky;top:-4px;z-index:1;margin:-4px -4px 2px;padding:4px 4px 2px;border-radius:${radiusLg} ${radiusLg} 0 0;background:${layer3}}`,
  `.codingns-dlg-head{box-sizing:border-box;display:flex;align-items:center;gap:4px;min-height:32px;padding:4px 8px 2px;color:${labelSecondary};font-size:12px;line-height:18px;font-weight:500}`,
  `.codingns-dlg-head[data-back=true]{padding:0 8px 4px 0}`,
  `.codingns-dlg-title{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`,
  `.codingns-dlg-head[data-back=true] .codingns-dlg-title{color:${labelPrimary};font-size:13px;line-height:20px}`,
  `.codingns-dlg-back{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;margin:0;padding:0;border:0;border-radius:${radiusSm};background:transparent;color:${labelSecondary};cursor:pointer;transition:background 120ms ease,color 120ms ease}`,
  `.codingns-dlg-back-icon{display:block;width:8px;height:8px;margin-left:3px;border-left:1.5px solid currentColor;border-bottom:1.5px solid currentColor;border-radius:1px;transform:rotate(45deg);pointer-events:none}`,
  `.codingns-dlg-search{box-sizing:border-box;display:block;width:100%;height:32px;margin:0 0 2px;padding:0 12px;border:${hairline} solid ${borderL4};border-radius:${radiusMd};background:${layer1};color:${labelPrimary};font:inherit;font-size:13px;line-height:20px;outline:none;transition:border-color 120ms ease}`,
  `.codingns-dlg-search::placeholder{color:${labelTertiary}}`,
  `.codingns-dlg-search:focus{border-color:${business}}`,
  `.codingns-dlg-search::-webkit-search-cancel-button{display:none}`,

  // ── 菜单行：Agent、角色、不能调思考强度的模型 ──────────────────
  `.codingns-dlg-item{box-sizing:border-box;min-height:34px;padding:6px 8px;border:0;border-radius:${radiusMd};background:transparent;color:${labelPrimary};font:inherit;text-align:left;scroll-margin-top:84px;scroll-margin-bottom:8px;transition:background 120ms ease}`,
  `button.codingns-dlg-item{cursor:pointer}`,
  `.codingns-dlg-item:focus-visible,.codingns-dlg-back:focus-visible,.codingns-dlg-level:focus-visible,.codingns-dlg-recent:focus-visible{outline:${focusRing};outline-offset:-2px}`,
  `.codingns-dlg-item[data-static=true]{cursor:default}`,
  `.codingns-dlg-detail{flex:0 1 auto;min-width:0;max-width:45%;overflow-wrap:anywhere;color:${labelTertiary};font-size:12px;line-height:18px}`,
  `.codingns-dlg-desc{color:${labelSecondary};font-size:12px;line-height:18px}`,
  `.codingns-dlg-empty{padding:8px;color:${labelSecondary}}`,

  // ── 上次选择的快捷入口 ───────────────────────────────────
  `.codingns-dlg-recent{box-sizing:border-box;display:flex;align-items:baseline;gap:8px;width:100%;margin:0 0 4px;padding:8px 10px;border:0;border-radius:${radiusMd};background:${moduleFill};color:inherit;font:inherit;text-align:left;overflow-wrap:anywhere;cursor:pointer;scroll-margin-top:84px;scroll-margin-bottom:8px;transition:background 120ms ease}`,
  `.codingns-dlg-recent-label{flex:none;color:${labelSecondary};font-size:12px;line-height:18px}`,
  `.codingns-dlg-recent strong{min-width:0;font-weight:500}`,

  // ── 模型 + 思考强度：模型名一行，下面是一条分段控件，点哪一档就选哪一档 ──
  `.codingns-dlg-model{box-sizing:border-box;padding:6px 4px 8px;border-radius:${radiusMd};scroll-margin-top:84px;scroll-margin-bottom:8px;transition:background 120ms ease}`,
  `.codingns-dlg-model[data-simple=true]{padding:0}`,
  `.codingns-dlg-model+.codingns-dlg-model{margin-top:2px}`,
  `.codingns-dlg-model>.codingns-dlg-item[data-static=true]{min-height:0;padding:2px 4px 6px;font-weight:500}`,
  `.codingns-dlg-levels{display:grid;grid-template-columns:repeat(auto-fit,minmax(52px,1fr));gap:2px;padding:2px;border-radius:${radiusMd};background:${hover}}`,
  `.codingns-dlg-level{box-sizing:border-box;min-width:0;height:28px;margin:0;padding:0 8px;border:0;border-radius:calc(${radiusMd} - 2px);background:transparent;color:${labelSecondary};font:inherit;font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;transition:background 120ms ease,color 120ms ease}`,
  `.codingns-dlg-level[data-selected=true]{background:${layer1};color:${labelPrimary};font-weight:500}`,

  // ── 悬停 / 键盘高亮 / 按下 ──────────────────────────────
  `@media (hover:hover){`
    + `button.codingns-dlg-item:hover,.codingns-dlg-back:hover{background:${hover};color:${labelPrimary}}`
    + `.codingns-dlg-recent:hover{background:${hover}}`
    + `.codingns-dlg-level:hover{background:${layer1};color:${labelPrimary}}`
    + `}`,
  `button.codingns-dlg-item[data-active=true]{background:${hover};color:${labelPrimary}}`,
  `.codingns-dlg-model>button.codingns-dlg-item[data-active=true]{box-shadow:inset 0 0 0 1.5px ${business}}`,
  `.codingns-dlg-recent[data-active=true]{background:${hover};box-shadow:inset 0 0 0 1.5px ${business}}`,
  `.codingns-dlg-model[data-active=true]{background:${hover}}`,
  `.codingns-dlg-level[data-active=true]{background:${layer1};color:${labelPrimary};font-weight:500;box-shadow:inset 0 0 0 1.5px ${business}}`,
  `button.codingns-dlg-item:active,.codingns-dlg-back:active,.codingns-dlg-recent:active{background:${active}}`,
  `.codingns-dlg-level:active{background:${layer1};color:${labelPrimary}}`,
].join('\n')

/** 样式只装一次；已存在同名 style 就直接复用。 */
export function ensureDelegatePopupStyle(doc: Document): void {
  if (doc.head === null || doc.head === undefined) return
  if (doc.querySelector(`style[data-plugin-css="${DELEGATE_POPUP_STYLE_ID}"]`) !== null) return
  const style = doc.createElement('style')
  style.setAttribute('data-plugin', 'codingns4dsh')
  style.setAttribute('data-plugin-css', DELEGATE_POPUP_STYLE_ID)
  style.textContent = DELEGATE_POPUP_CSS
  doc.head.appendChild(style)
}
