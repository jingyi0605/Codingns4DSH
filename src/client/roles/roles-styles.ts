/**
 * 角色管理界面（列表页、编辑弹窗、卡片）共用的样式表。
 *
 * 几何和配色逐项对齐 DSH 自带的 UI 原子组件（dsh-client-ui-primitives）：
 * - 按钮：sm 28px / 圆角 8，md 36px / 圆角 12；主按钮用品牌填充，描边按钮用 0.5px 内描边。
 * - 输入框：圆角 12，0.5px `border-l4` 描边，聚焦时只把描边换成 `state-business-primary`。
 * - 卡片：无描边、无阴影，`bg-module-platform` 浅灰填充，悬停只换底色。
 * - 分段控件：`interactive-bg-hover` 轨道 + `bg-layer-1` 选中块。
 * - 模态框：`radius-panel` 大圆角、`bg-layer-2` 底色、`elevation-prominent` 阴影，标题与底栏之间不画分隔线。
 *
 * 内联样式表达不了 :hover / :focus-visible / 媒体查询，因此交互态和布局都放在这里。
 */

const STYLE_ID = 'codingns4dsh-roles-style'

const business = 'var(--dsw-alias-state-business-primary,#4176e6)'
const focusRing = `var(--dsw-focus-ring-width,2px) solid ${business}`
const hairline = 'var(--dsh-hairline-width,0.5px)'
const hover = 'var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))'
const active = 'var(--dsw-alias-interactive-bg-active,rgba(38,49,72,.1))'
const labelPrimary = 'var(--dsw-alias-label-primary,CanvasText)'
const labelSecondary = 'var(--dsw-alias-label-secondary,GrayText)'
const labelTertiary = 'var(--dsw-alias-label-tertiary,GrayText)'
const moduleFill = 'var(--dsw-alias-bg-module-platform,rgba(127,127,127,.08))'
const layer1 = 'var(--dsw-alias-bg-layer-1,Canvas)'
const layer2 = 'var(--dsw-alias-bg-layer-2,Canvas)'
const layer3 = 'var(--dsw-alias-bg-layer-3,Canvas)'
const borderL2 = 'var(--dsw-alias-border-l2,rgba(0,0,0,.1))'
const borderL3 = 'var(--dsw-alias-border-l3,rgba(0,0,0,.12))'
const borderL4 = 'var(--dsw-alias-border-l4,rgba(0,0,0,.16))'
const errorColor = 'var(--dsw-alias-state-error-primary,#b42318)'
const radiusSm = 'var(--dsw-radius-sm,8px)'
const radiusMd = 'var(--dsw-radius-md,12px)'
const radiusLg = 'var(--dsw-radius-lg,16px)'
const radiusPanel = 'var(--dsw-radius-panel,28px)'
const codeFont = 'var(--dsw-font-markdown-code-font-family,ui-monospace,SFMono-Regular,Menlo,monospace)'

export const ROLES_STYLE_CSS = [
  // ── 按钮 ───────────────────────────────────────────────
  `.codingns-role-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 12px;border:0;border-radius:${radiusSm};background:transparent;color:${labelPrimary};font:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background 120ms ease,color 120ms ease}`,
  `.codingns-role-btn[data-size=sm]{height:28px;padding:0 10px;font-size:12px;line-height:18px}`,
  `.codingns-role-btn[data-size=md]{height:36px;padding:0 16px;border-radius:${radiusMd};font-size:14px;line-height:22px}`,
  `.codingns-role-btn[data-variant=primary]{background:var(--dsw-alias-button-primary-fill,#111);color:var(--dsw-alias-label-primary-foreground,#fff)}`,
  `.codingns-role-btn[data-variant=outline]{box-shadow:inset 0 0 0 ${hairline} ${borderL3}}`,
  `.codingns-role-btn[data-variant=outline][aria-expanded=true]{background:${active}}`,
  `.codingns-role-btn:disabled{opacity:.4;cursor:not-allowed}`,
  `.codingns-role-icon-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;padding:0;border:0;border-radius:${radiusSm};background:transparent;color:${labelSecondary};cursor:pointer;transition:background 120ms ease,color 120ms ease}`,
  `.codingns-role-icon-btn[data-size=sm]{width:28px;height:28px}`,
  `.codingns-role-icon-btn:disabled{opacity:.4;cursor:not-allowed}`,
  `@media (hover:hover){`
    + `.codingns-role-btn[data-variant=primary]:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#333)}`
    + `.codingns-role-btn:not([data-variant=primary]):hover:not(:disabled),.codingns-role-icon-btn:hover:not(:disabled){background:${hover};color:${labelPrimary}}`
    + `.codingns-role-icon-btn[data-tone=danger]:hover:not(:disabled){background:color-mix(in srgb,${errorColor} 10%,transparent);color:${errorColor}}`
    + `}`,
  `.codingns-role-btn:not([data-variant=primary]):active:not(:disabled),.codingns-role-icon-btn:active:not(:disabled){background:${active}}`,

  // ── 输入框、下拉框、多行文本 ─────────────────────────────
  `.codingns-role-field{box-sizing:border-box;display:block;width:100%;min-width:0;height:36px;margin:0;padding:0 12px;border:${hairline} solid ${borderL4};border-radius:${radiusMd};background:${layer3};color:${labelPrimary};font:inherit;font-size:14px;line-height:22px;outline:none;transition:border-color 120ms ease}`,
  `.codingns-role-field::placeholder{color:${labelTertiary}}`,
  `.codingns-role-field:focus,.codingns-role-field[aria-expanded=true]{border-color:${business}}`,
  `.codingns-role-field:disabled{opacity:.5;cursor:not-allowed}`,
  `textarea.codingns-role-field{height:auto;min-height:260px;padding:12px 14px;resize:vertical;font-family:${codeFont};font-size:13px;line-height:1.7}`,
  `.codingns-role-select{position:relative;display:block;min-width:0}`,
  `.codingns-role-select>select,.codingns-role-select>button{appearance:none;-webkit-appearance:none;padding-right:36px;cursor:pointer;text-align:left}`,
  `.codingns-role-select>button{display:flex;align-items:center;gap:8px}`,
  `.codingns-role-select>svg{position:absolute;top:50%;right:12px;transform:translateY(-50%);color:${labelTertiary};pointer-events:none}`,

  // ── 搜索框：DSH Input 的 32px 规格 ─────────────────────────
  `.codingns-role-search{box-sizing:border-box;display:flex;align-items:center;gap:6px;flex:0 1 240px;min-width:160px;height:32px;padding:0 10px;border:${hairline} solid ${borderL4};border-radius:${radiusMd};background:${layer1};color:${labelTertiary};transition:border-color 120ms ease}`,
  `.codingns-role-search:focus-within{border-color:${business}}`,
  `.codingns-role-search input{flex:1;min-width:0;margin:0;padding:0;border:0;outline:none;background:transparent;color:${labelPrimary};font:inherit;font-size:13px;line-height:20px}`,
  `.codingns-role-search input::placeholder{color:${labelTertiary}}`,
  `.codingns-role-search input::-webkit-search-cancel-button{display:none}`,

  // ── 筛选胶囊：DSH Pill ───────────────────────────────────
  `.codingns-role-pill{box-sizing:border-box;display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 12px;border:0;border-radius:999px;background:transparent;color:${labelSecondary};font:inherit;font-size:12px;line-height:18px;cursor:pointer;transition:background 120ms ease,color 120ms ease}`,
  `.codingns-role-pill[aria-pressed=true]{color:${labelPrimary};background:var(--dsw-alias-button-ghost-active-fill,${active});box-shadow:inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border,${borderL3})}`,
  `@media (hover:hover){.codingns-role-pill:hover:not([aria-pressed=true]){background:${hover};color:${labelPrimary}}}`,

  // ── 角色卡片 ─────────────────────────────────────────────
  `.codingns-role-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr));gap:8px}`,
  // 卡片底色放进变量：悬停时换成不透明的加深色，浮在右侧的操作按钮用同一个颜色做渐隐底，不会露出下面的文字。
  `.codingns-role-card{--codingns-role-card-bg:${moduleFill};box-sizing:border-box;position:relative;display:flex;align-items:center;gap:12px;min-width:0;padding:10px 12px;border-radius:${radiusMd};background:var(--codingns-role-card-bg);color:${labelPrimary};transition:background 120ms ease}`,
  `.codingns-role-card[data-interactive]{cursor:pointer}`,
  `@media (hover:hover){.codingns-role-card[data-interactive]:hover{--codingns-role-card-bg:color-mix(in srgb,${labelPrimary} 5%,${moduleFill})}}`,
  `.codingns-role-card-actions{position:absolute;top:0;right:0;bottom:0;display:inline-flex;align-items:center;gap:2px;padding:0 8px 0 28px;background:linear-gradient(to right,transparent,var(--codingns-role-card-bg) 24px);border-radius:0 ${radiusMd} ${radiusMd} 0;opacity:0;pointer-events:none;transition:opacity 120ms ease}`,
  `.codingns-role-card:hover .codingns-role-card-actions,.codingns-role-card:focus-within .codingns-role-card-actions{opacity:1;pointer-events:auto}`,
  // 触屏设备没有悬停：按钮常显并参与排版，不遮挡文字。
  `@media (hover:none){.codingns-role-card-actions{position:static;flex:none;margin-right:-4px;padding-left:0;background:none;transform:none;opacity:1;pointer-events:auto}}`,
  `.codingns-role-empty{display:flex;flex-direction:column;align-items:center;gap:6px;padding:48px 24px;border-radius:${radiusLg};background:${moduleFill};text-align:center}`,

  // ── 分段控件：DSH SegmentedControl ─────────────────────────
  `.codingns-role-segmented{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:4px;border-radius:${radiusMd};background:${hover}}`,
  `.codingns-role-segmented>button{box-sizing:border-box;height:28px;padding:0 10px;border:0;border-radius:${radiusSm};background:transparent;color:${labelSecondary};font:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;cursor:pointer;transition:color 120ms ease,background 120ms ease}`,
  `.codingns-role-segmented>button[aria-selected=true]{background:${layer1};color:${labelPrimary};box-shadow:var(--dsw-elevation-soft,0 1px 2px rgba(0,0,0,.06))}`,
  `.codingns-role-segmented>button span{margin-left:4px;color:${labelTertiary};font-variant-numeric:tabular-nums}`,
  `@media (hover:hover){.codingns-role-segmented>button:hover{color:${labelPrimary}}}`,

  // ── 头像格子与主题色 ─────────────────────────────────────
  `.codingns-role-avatar-grid{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px}`,
  `.codingns-role-avatar-grid[data-kind=portraits]{grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}`,
  `.codingns-role-avatar-tile{display:block;aspect-ratio:1;padding:0;border:0;border-radius:${radiusMd};background:${moduleFill};overflow:hidden;cursor:pointer;transition:box-shadow 120ms ease}`,
  `.codingns-role-avatar-tile img{display:block;width:100%;height:100%;object-fit:cover}`,
  `@media (hover:hover){.codingns-role-avatar-tile:hover:not([aria-pressed=true]){box-shadow:0 0 0 2px ${borderL3}}}`,
  `.codingns-role-avatar-tile[aria-pressed=true]{box-shadow:0 0 0 2px ${layer2},0 0 0 4px ${business}}`,
  `.codingns-role-swatch{width:20px;height:20px;padding:0;border:0;border-radius:50%;background:var(--codingns-role-swatch);cursor:pointer;transition:box-shadow 120ms ease}`,
  `.codingns-role-swatch[aria-pressed=true]{box-shadow:0 0 0 2px ${layer2},0 0 0 4px var(--codingns-role-swatch)}`,

  // ── 弹出菜单：DSH MenuSurface + Menu.item ──────────────────
  `.codingns-role-menu{position:absolute;top:calc(100% + 6px);left:0;right:0;z-index:10100;box-sizing:border-box;display:flex;flex-direction:column;gap:2px;min-width:220px;max-height:280px;overflow-y:auto;padding:4px;border-radius:${radiusLg};background:var(--dsw-menu-surface-fill,${layer3});box-shadow:var(--dsw-elevation-prominent,0 12px 40px rgba(0,0,0,.18));color:${labelPrimary}}`,
  `.codingns-role-menu[data-align=end]{left:auto;right:0;width:max-content;min-width:240px}`,
  `.codingns-role-menu-title{padding:6px 8px 4px;color:${labelTertiary};font-size:12px;line-height:18px}`,
  `.codingns-role-menu-item{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:6px 8px;border:0;border-radius:${radiusMd};background:transparent;color:${labelPrimary};font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}`,
  `.codingns-role-menu-item:disabled{opacity:.4;cursor:not-allowed}`,
  `.codingns-role-menu-item[aria-selected=true]{font-weight:500}`,
  `@media (hover:hover){.codingns-role-menu-item:hover:not(:disabled){background:${hover}}}`,
  `.codingns-role-menu-item:focus-visible{background:${hover};outline:none}`,

  // ── 标签：DSH Tag 的胶囊规格 ─────────────────────────────
  `.codingns-role-tag{display:inline-flex;align-items:center;flex:none;padding:1px 8px;border-radius:999px;background:${moduleFill};color:${labelSecondary};font-size:11px;line-height:17px;font-weight:500;white-space:nowrap}`,
  `.codingns-role-tag[data-tone=outline]{background:transparent;box-shadow:inset 0 0 0 ${hairline} ${borderL4};color:${labelTertiary}}`,

  // ── 审批弹窗里的字段对比 ─────────────────────────────────
  `.codingns-role-diff{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border-radius:${radiusLg};background:${moduleFill}}`,
  `.codingns-role-diff-panes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}`,
  `.codingns-role-diff-panes[data-layout=stack]{grid-template-columns:minmax(0,1fr)}`,
  `.codingns-role-diff-pane{display:flex;flex-direction:column;gap:4px;min-width:0;padding:8px 12px;border-radius:${radiusMd};font-size:13px;line-height:20px;white-space:pre-wrap;overflow-wrap:anywhere}`,
  `.codingns-role-diff-pane[data-kind=before]{background:var(--dsw-alias-code-diff-deleted,rgba(239,68,68,.13))}`,
  `.codingns-role-diff-pane[data-kind=after]{background:var(--dsw-alias-code-diff-added,rgba(34,197,94,.13))}`,
  `.codingns-role-diff-pane>small{font-size:11px;line-height:17px;font-weight:500;color:${labelSecondary}}`,
  `.codingns-role-diff-pane pre{margin:0;max-height:200px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-family:${codeFont};font-size:12px;line-height:1.65}`,
  `@media (max-width:560px){.codingns-role-diff-panes{grid-template-columns:minmax(0,1fr)}}`,

  // ── 提示条：DSH Tag 的色调 ───────────────────────────────
  `.codingns-role-note{box-sizing:border-box;padding:8px 12px;border-radius:${radiusMd};background:${hover};color:${labelPrimary};font-size:13px;line-height:20px;overflow-wrap:anywhere}`,
  `.codingns-role-note[data-tone=error]{background:color-mix(in srgb,${errorColor} 10%,transparent);color:${errorColor}}`,
  `.codingns-role-note[data-tone=success]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16803c) 10%,transparent)}`,

  // ── 编辑弹窗：DSH Modal ──────────────────────────────────
  `.codingns-role-modal-root{position:fixed;inset:0;z-index:10050;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}`,
  `.codingns-role-modal-mask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.24));backdrop-filter:var(--dsw-mask-blur,none);animation:codingns-role-fade var(--ds-transition-duration,.2s) ease}`,
  `.codingns-role-modal{position:relative;z-index:1;box-sizing:border-box;display:flex;flex-direction:column;width:min(1000px,100%);max-height:100%;border-radius:${radiusPanel};background:${layer2};box-shadow:var(--dsw-elevation-prominent,0 12px 40px rgba(0,0,0,.25));color:${labelPrimary};overflow:hidden;animation:codingns-role-fade var(--ds-transition-duration,.2s) ease}`,
  `.codingns-role-modal[data-size=compact]{width:min(680px,100%)}`,
  `.codingns-role-modal-stack{display:flex;flex-direction:column;gap:12px;flex:1 1 auto;min-height:0;padding:8px 24px 4px;overflow-y:auto}`,
  `.codingns-role-modal-header{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none;padding:22px 24px 12px}`,
  `.codingns-role-modal-title{margin:0;font-size:16px;line-height:24px;font-weight:500}`,
  `.codingns-role-modal-body{display:grid;grid-template-columns:300px minmax(0,1fr);gap:32px;flex:1 1 auto;min-height:0;padding:8px 24px 4px;overflow-y:auto}`,
  `.codingns-role-modal-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none;padding:16px 24px 24px}`,
  `.codingns-role-column{display:flex;flex-direction:column;gap:20px;min-width:0}`,
  `.codingns-role-section{display:flex;flex-direction:column;gap:10px;min-width:0}`,
  `.codingns-role-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:28px}`,
  `.codingns-role-label{color:${labelPrimary};font-size:13px;line-height:20px;font-weight:500}`,
  `.codingns-role-label small{margin-left:6px;color:${labelTertiary};font-size:12px;font-weight:400}`,
  `.codingns-role-hint{color:${labelTertiary};font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}`,
  `.codingns-role-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}`,
  `.codingns-role-divider{height:0;border-top:${hairline} solid ${borderL2}}`,
  `@keyframes codingns-role-fade{from{opacity:0}to{opacity:1}}`,
  `@media (prefers-reduced-motion:reduce){.codingns-role-modal,.codingns-role-modal-mask{animation:none}}`,
  // 窄屏：单列，先填名称和模型，再选外观；头像格子缩小，底栏允许换行。
  `@media (max-width:760px){`
    + `.codingns-role-modal-root{padding:12px}`
    + `.codingns-role-modal{border-radius:20px}`
    + `.codingns-role-modal-header{padding:18px 16px 10px}`
    + `.codingns-role-modal-body{grid-template-columns:minmax(0,1fr);gap:28px;padding:4px 16px}`
    + `.codingns-role-column[data-column=fields]{order:-1}`
    + `.codingns-role-avatar-grid{grid-template-columns:repeat(8,minmax(0,1fr))}`
    + `.codingns-role-avatar-grid[data-kind=portraits]{grid-template-columns:repeat(6,minmax(0,1fr))}`
    + `.codingns-role-modal-footer{flex-wrap:wrap;padding:12px 16px 16px}`
    + `.codingns-role-modal-footer>div:last-child{margin-left:auto}`
    + `}`,
  `@media (max-width:560px){.codingns-role-pair{grid-template-columns:minmax(0,1fr)}textarea.codingns-role-field{min-height:200px}}`,

  // ── 焦点环：所有可点元素统一用 DSH 的焦点色 ────────────────
  `.codingns-role-btn:focus-visible,.codingns-role-icon-btn:focus-visible,.codingns-role-pill:focus-visible,.codingns-role-card:focus-visible,.codingns-role-swatch:focus-visible,.codingns-role-avatar-tile:focus-visible{outline:${focusRing};outline-offset:2px}`,
  `.codingns-role-segmented>button:focus-visible{outline:${focusRing};outline-offset:-2px}`,
].join('')

/** 注入（或刷新）角色界面样式表；列表页和编辑弹窗都会调用，重复调用只更新内容。 */
export function ensureRolesStyles(): void {
  if (typeof document === 'undefined') return
  const existing = document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`)
  if (existing !== null) {
    if (existing.textContent !== ROLES_STYLE_CSS) existing.textContent = ROLES_STYLE_CSS
    return
  }
  const style = document.createElement('style')
  style.dataset.plugin = 'codingns4dsh'
  style.dataset.pluginCss = STYLE_ID
  style.textContent = ROLES_STYLE_CSS
  document.head.appendChild(style)
}
