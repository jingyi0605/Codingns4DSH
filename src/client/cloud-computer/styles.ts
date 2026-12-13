/**
 * 云电脑窗口与弹窗共用的样式表。
 *
 * 几何和配色对齐 DSH 自带的 UI 原子组件（dsh-client-ui-primitives），与 `roles/roles-styles.ts` 保持同一套规格：
 * - 按钮：sm 28px / 圆角 8，md 36px / 圆角 12；主按钮用品牌填充，描边按钮用 0.5px 内描边。
 * - 输入框：圆角 12，0.5px `border-l4` 描边，聚焦时只把描边换成 `state-business-primary`。
 * - 卡片：无描边、无阴影，`bg-module-platform` 浅灰填充，悬停只换底色。
 * - 弹窗：`radius-panel` 大圆角、`bg-layer-2` 底色、`elevation-prominent` 阴影，标题与底栏之间不画分隔线。
 *
 * 只有会随状态变化的布局（网格行列、侧栏宽度、画布缩放）才写成内联样式，其余外观一律在这里。
 * 带 `data-codingns-cc-*` 的属性是测试和其他模块的稳定钩子，不要用它们承载样式之外的含义。
 */

export const CLOUD_COMPUTER_STYLE_ATTRIBUTE = 'data-codingns-cc-styles'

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
const successColor = 'var(--dsw-alias-state-success-primary,#16803c)'
const warningColor = 'var(--dsw-alias-state-warning-primary,#d99a00)'
const primaryFill = 'var(--dsw-alias-button-primary-fill,#111)'
const primaryHover = 'var(--dsw-alias-button-primary-hover,#333)'
const primaryForeground = 'var(--dsw-alias-label-primary-foreground,#fff)'
const radiusSm = 'var(--dsw-radius-sm,8px)'
const radiusMd = 'var(--dsw-radius-md,12px)'
const radiusLg = 'var(--dsw-radius-lg,16px)'
const radiusPanel = 'var(--dsw-radius-panel,28px)'
const elevationProminent = 'var(--dsw-elevation-prominent,0 12px 40px rgba(0,0,0,.25))'
const elevationSoft = 'var(--dsw-elevation-soft,0 1px 2px rgba(0,0,0,.06))'
const codeFont = 'var(--dsw-font-markdown-code-font-family,ui-monospace,SFMono-Regular,Menlo,monospace)'
const easeOut = 'cubic-bezier(.22,1,.36,1)'
const mask = 'var(--dsw-alias-bg-mask-1,rgba(0,0,0,.32))'

/** 桌面画面的深色底和覆盖层：画面本身不跟随主题，所以这里用固定色。 */
const canvasBackground = '#101418'
const canvasOverlayBackground = 'rgba(12,16,22,.72)'
const canvasOverlayText = '#f3f6fa'

const mobile = '[data-codingns-cc-modal][data-mobile="true"]'

export const CLOUD_COMPUTER_STYLE_CSS = `
@keyframes codingnsCcSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@keyframes codingnsCcPulseRing {
  0% { transform: scale(.92); opacity: .72; }
  50% { transform: scale(1.16); opacity: .22; }
  100% { transform: scale(.92); opacity: .72; }
}
@keyframes codingnsCcProgressSlide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(260%); }
}
@keyframes codingnsCcFade { from { opacity: 0; } to { opacity: 1; } }

/* Window shell */
.cc-modal {
  position: fixed; inset: 0; z-index: 9999;
  box-sizing: border-box; display: flex; align-items: center; justify-content: center;
  padding: 16px; background: ${mask};
  animation: codingnsCcFade 160ms ease;
}
.cc-window {
  box-sizing: border-box; display: flex; flex-direction: column; overflow: hidden;
  padding: 0; border-radius: ${radiusPanel}; background: ${layer2}; color: ${labelPrimary};
  box-shadow: ${elevationProminent};
}
.cc-header {
  box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; gap: 10px;
  flex: 0 0 auto; min-width: 0; min-height: 56px; padding: 14px 16px 10px 16px;
}
.cc-header-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cc-header-actions { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; }
.cc-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
.cc-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.cc-panel { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.cc-layout {
  display: grid; align-items: stretch; flex: 1 1 auto; min-height: 0; gap: 0;
  transition: grid-template-columns 240ms ${easeOut};
}

/* Buttons */
.cc-btn {
  box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 28px; padding: 0 12px; border: 0; border-radius: ${radiusSm};
  background: transparent; color: ${labelPrimary}; font: inherit; font-size: 12px; line-height: 18px; font-weight: 500;
  white-space: nowrap; cursor: pointer; outline: none; -webkit-tap-highlight-color: transparent;
  box-shadow: inset 0 0 0 ${hairline} ${borderL3};
  transition: background 120ms ease, color 120ms ease, box-shadow 120ms ease, transform 90ms ease, opacity 120ms ease;
}
.cc-btn[data-variant="primary"] { background: ${primaryFill}; color: ${primaryForeground}; box-shadow: none; }
.cc-btn[data-variant="danger"] { color: ${errorColor}; box-shadow: inset 0 0 0 ${hairline} ${errorColor}; }
.cc-btn[data-size="md"] { min-height: 36px; padding: 0 16px; border-radius: ${radiusMd}; font-size: 14px; line-height: 22px; }
.cc-btn[data-variant="link"] {
  min-height: 0; padding: 0; border-radius: 0; background: transparent; box-shadow: none;
  color: ${business}; font-size: 12px; font-weight: 500;
}
.cc-btn[data-variant="link"][data-tone="muted"] { color: ${labelSecondary}; font-weight: 400; }
.cc-btn:active:not(:disabled) { transform: scale(.97); }
.cc-btn:disabled, .cc-icon-btn:disabled { opacity: .4; cursor: not-allowed; transform: none; }

.cc-icon-btn {
  box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; flex: none;
  min-width: 28px; height: 28px; padding: 0 6px; border: 0; border-radius: ${radiusSm};
  background: transparent; color: ${labelSecondary}; cursor: pointer; outline: none; -webkit-tap-highlight-color: transparent;
  transition: background 120ms ease, color 120ms ease, transform 90ms ease, opacity 120ms ease;
}
.cc-icon-btn[data-size="sm"] { min-width: 24px; height: 24px; padding: 0 4px; border-radius: ${radiusSm}; }
.cc-icon-btn[data-variant="primary"] { background: ${primaryFill}; color: ${primaryForeground}; }
.cc-icon-btn[aria-expanded="true"]:not([data-codingns-cc-sidebar-toggle]):not([data-variant="primary"]) {
  background: ${active}; color: ${labelPrimary};
}
.cc-icon-btn:active:not(:disabled):not([data-variant="primary"]) { background: ${active}; transform: scale(.94); }
.cc-btn[data-busy="true"] svg, .cc-icon-btn[data-busy="true"] svg { animation: codingnsCcSpin .75s linear infinite; }

@media (hover: hover) {
  .cc-btn[data-variant="primary"]:hover:not(:disabled), .cc-icon-btn[data-variant="primary"]:hover:not(:disabled) { background: ${primaryHover}; }
  .cc-btn:not([data-variant="primary"]):not([data-variant="link"]):hover:not(:disabled) { background: ${hover}; }
  .cc-btn[data-variant="danger"]:hover:not(:disabled) { background: color-mix(in srgb, ${errorColor} 10%, transparent); }
  .cc-btn[data-variant="link"]:hover:not(:disabled) { text-decoration: underline; }
  .cc-icon-btn:not([data-variant="primary"]):hover:not(:disabled) { background: ${hover}; color: ${labelPrimary}; }
  .cc-icon-btn[data-codingns-cc-danger]:hover:not(:disabled) { background: color-mix(in srgb, ${errorColor} 10%, transparent); color: ${errorColor}; }
}
.cc-btn:focus-visible, .cc-icon-btn:focus-visible, .cc-tree-toggle:focus-visible, .cc-session-close:focus-visible,
.cc-session:focus-visible, .cc-menu-item:focus-visible, .cc-canvas:focus-visible {
  outline: ${focusRing}; outline-offset: 2px;
}

/* Form controls */
.cc-form { display: flex; flex-direction: column; gap: 12px; }
.cc-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; color: ${labelSecondary}; font-size: 12px; line-height: 18px; }
.cc-input, .cc-select {
  box-sizing: border-box; display: block; width: 100%; min-width: 0; height: 36px; margin: 0; padding: 0 12px;
  border: ${hairline} solid ${borderL4}; border-radius: ${radiusMd}; background: ${layer3}; color: ${labelPrimary};
  font: inherit; font-size: 13px; line-height: 20px; outline: none; transition: border-color 120ms ease;
}
.cc-input[data-size="sm"], .cc-select[data-size="sm"] { height: 28px; padding: 0 8px; border-radius: ${radiusSm}; font-size: 12px; }
.cc-input::placeholder { color: ${labelTertiary}; }
.cc-input:focus, .cc-select:focus { border-color: ${business}; }
.cc-input:disabled, .cc-select:disabled { opacity: .5; cursor: not-allowed; }
.cc-select {
  appearance: none; -webkit-appearance: none; padding-right: 32px; cursor: pointer;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23888' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
  background-repeat: no-repeat; background-position: right 12px center;
}
.cc-input[data-width="xs"] { width: 84px; flex: none; }
.cc-input[data-width="sm"] { width: 140px; flex: none; }
.cc-input[data-width="grow"] { flex: 1 1 160px; width: auto; }
.cc-check { display: flex; align-items: flex-start; gap: 8px; color: ${labelPrimary}; font-size: 12px; line-height: 18px; cursor: pointer; }
.cc-check[data-tone="muted"] { padding-left: 20px; color: ${labelSecondary}; }
.cc-check input { margin: 2px 0 0; accent-color: ${primaryFill}; }
.cc-grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.cc-grid-host-port { display: grid; grid-template-columns: minmax(0, 1fr) 116px; gap: 10px; }
.cc-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cc-row[data-wrap] { flex-wrap: wrap; }
.cc-row[data-justify="between"] { justify-content: space-between; }
.cc-row[data-justify="end"] { justify-content: flex-end; }
.cc-stack { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.cc-hint { margin: 0; color: ${labelTertiary}; font-size: 12px; line-height: 18px; }
.cc-error { color: ${errorColor}; font-size: 12px; line-height: 18px; }
.cc-muted { color: ${labelSecondary}; }
.cc-strong { color: ${labelPrimary}; font-size: 12px; font-weight: 500; line-height: 18px; }
.cc-sep { color: ${labelSecondary}; font-size: 12px; }

/* Notes and code blocks */
.cc-note {
  box-sizing: border-box; padding: 8px 12px; border-radius: ${radiusMd}; background: ${hover}; color: ${labelPrimary};
  font-size: 12px; line-height: 18px; overflow-wrap: anywhere;
}
.cc-note[data-tone="accent"] { background: color-mix(in srgb, ${business} 10%, transparent); color: ${business}; }
.cc-note[data-tone="success"] { background: color-mix(in srgb, ${successColor} 10%, transparent); color: ${successColor}; }
.cc-note[data-tone="error"] { background: color-mix(in srgb, ${errorColor} 10%, transparent); color: ${errorColor}; }
.cc-note[data-tone="muted"] { color: ${labelSecondary}; }
.cc-card-block {
  box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; padding: 12px 14px;
  border-radius: ${radiusMd}; background: ${moduleFill};
}
.cc-code {
  margin: 0; padding: 10px 12px; border-radius: ${radiusMd}; background: ${moduleFill}; color: ${labelPrimary};
  font-family: ${codeFont}; font-size: 11px; line-height: 1.55; white-space: pre-wrap; word-break: break-all; user-select: all;
}
.cc-kv { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; line-height: 18px; }
.cc-kv>span:first-child { color: ${labelSecondary}; }
.cc-kv>span:last-child { color: ${labelPrimary}; font-weight: 500; word-break: break-all; text-align: right; }
.cc-link { color: ${business}; font-size: 12px; text-decoration: underline; }
.cc-details { display: flex; flex-direction: column; gap: 8px; font-size: 12px; }
.cc-details>summary { cursor: pointer; color: ${labelSecondary}; }

/* Tags and badges */
.cc-tag {
  display: inline-flex; align-items: center; flex: none; padding: 0 7px; border-radius: 999px; border: 0;
  background: ${moduleFill}; color: ${labelSecondary}; font: inherit; font-size: 10px; line-height: 16px; font-weight: 500; white-space: nowrap;
}
.cc-tag[data-tone="solid"] { background: ${primaryFill}; color: ${primaryForeground}; }
.cc-tag[data-tone="accent"] { background: transparent; color: ${business}; box-shadow: inset 0 0 0 ${hairline} ${business}; cursor: pointer; }
.cc-chip {
  display: inline-flex; align-items: center; flex: none; padding: 0 8px; border-radius: 999px;
  background: transparent; color: ${labelSecondary}; font-size: 11px; line-height: 18px; font-variant-numeric: tabular-nums; white-space: nowrap;
  box-shadow: inset 0 0 0 ${hairline} ${borderL4};
}
.cc-chip[data-tone="accent"] { color: ${business}; box-shadow: inset 0 0 0 ${hairline} ${business}; }
.cc-count { margin-left: 3px; color: ${labelSecondary}; font-size: 10px; font-weight: 600; line-height: 1; }

/* Sidebar */
.cc-sidebar {
  box-sizing: border-box; display: flex; flex-direction: column; min-width: 0; min-height: 0; max-width: 100%;
  padding: 0; background: ${layer1}; overflow: hidden;
}
.cc-sidebar-inner { box-sizing: border-box; display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.cc-sidebar-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex: 0 0 auto; min-height: 44px; padding: 12px 14px 6px; box-sizing: border-box; }
.cc-sidebar-heading { color: ${labelTertiary}; font-size: 12px; line-height: 18px; font-weight: 500; }
.cc-computers { display: flex; flex-direction: column; gap: 4px; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 2px 8px 12px; box-sizing: border-box; }
.cc-group { display: flex; flex-direction: column; gap: 2px; padding: 6px; border-radius: ${radiusMd}; background: transparent; }
.cc-group[data-selected="true"] { background: ${moduleFill}; }
.cc-card { display: flex; flex-direction: column; gap: 3px; padding: 2px 2px 4px; }
.cc-card-top { display: flex; align-items: center; justify-content: space-between; gap: 4px; min-width: 0; }
.cc-card-icon { flex: 0 0 auto; color: ${labelSecondary}; }
.cc-group[data-selected="true"] .cc-card-icon { color: ${business}; }
.cc-computer-name {
  flex: 1 1 auto; min-width: 0; padding: 0; border: 0; background: transparent; color: ${labelPrimary};
  font: inherit; font-size: 13px; line-height: 20px; font-weight: 500; text-align: left; cursor: pointer;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; outline: none;
}
.cc-computer-name:focus-visible { text-decoration: underline; }
.cc-card-line { padding-left: 22px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: ${labelSecondary}; font-size: 11px; line-height: 16px; }
.cc-card-line[data-tone="error"] { color: ${errorColor}; white-space: normal; }
.cc-card-actions { display: flex; align-items: center; gap: 2px; padding-left: 18px; margin-top: 2px; }
.cc-tree-toggle, .cc-session-close {
  display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; padding: 0; border: 0;
  border-radius: 4px; background: transparent; color: ${labelSecondary}; cursor: pointer; outline: none;
  transition: background 120ms ease, color 120ms ease, transform 90ms ease;
}
.cc-tree-toggle { width: 18px; height: 18px; }
.cc-session-close { width: 16px; height: 16px; }
.cc-tree-toggle:active { transform: scale(.88); }
@media (hover: hover) {
  .cc-tree-toggle:hover { background: ${hover}; color: ${labelPrimary}; }
  .cc-session-close:hover { background: color-mix(in srgb, ${errorColor} 10%, transparent); color: ${errorColor}; }
  .cc-computer-name:hover { color: ${business}; }
}

.cc-branches { display: flex; flex-direction: column; padding-left: 8px; margin-top: 2px; }
.cc-branch { position: relative; padding: 2px 0 2px 16px; }
.cc-branch-v { position: absolute; left: 6px; top: 0; bottom: 0; width: 1px; background: ${borderL3}; pointer-events: none; }
.cc-branch[data-last="true"] .cc-branch-v { bottom: 50%; }
.cc-branch-h { position: absolute; left: 6px; top: 50%; width: 10px; height: 1px; background: ${borderL3}; pointer-events: none; }
.cc-empty-branch { padding: 4px 4px 4px 16px; color: ${labelTertiary}; font-size: 11px; }
.cc-session {
  position: relative; display: flex; flex-direction: column; gap: 2px; padding: 5px 8px; border-radius: ${radiusSm};
  background: transparent; cursor: pointer; outline: none; transition: background 120ms ease, transform 90ms ease;
}
.cc-session[data-active="true"] { background: ${active}; }
.cc-session:active { transform: scale(.985); }
@media (hover: hover) { .cc-session[data-active="false"]:hover { background: ${hover}; } }
.cc-session-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.cc-session-icon { flex: 0 0 auto; color: ${labelSecondary}; }
.cc-session[data-active="true"] .cc-session-icon { color: ${business}; }
.cc-session-name {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: ${labelSecondary}; font-size: 12px; line-height: 18px; font-weight: 400;
}
.cc-session[data-active="true"] .cc-session-name { color: ${labelPrimary}; font-weight: 500; }
.cc-usage { display: flex; align-items: center; gap: 6px; min-width: 0; padding-left: 18px; }
.cc-usage-dot { flex: 0 0 auto; width: 6px; height: 6px; border-radius: 999px; background: ${successColor}; }
.cc-usage-dot[data-usage-kind="self"] { background: ${business}; }
.cc-usage-dot[data-usage-kind="other_user"] { background: ${warningColor}; }
.cc-usage-dot[data-usage-kind="agent"] { background: ${labelPrimary}; }
.cc-usage-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: ${labelTertiary}; font-size: 11px; line-height: 16px; }

/* Main area: toolbar, canvas, empty state */
.cc-main { box-sizing: border-box; display: flex; flex-direction: column; gap: 10px; min-width: 0; min-height: 0; overflow-x: hidden; overflow-y: auto; padding: 4px 16px 16px; }
.cc-viewer { position: relative; display: flex; flex-direction: column; flex: 1 1 auto; gap: 8px; min-height: 0; }
.cc-toolbar {
  position: relative; box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap;
  gap: 8px; padding: 6px 8px; border-radius: ${radiusMd}; background: ${moduleFill};
}
.cc-toolbar-left { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
.cc-toolbar-right { display: flex; align-items: center; flex-wrap: wrap; gap: 2px; }
.cc-quick-apps { display: flex; align-items: center; gap: 2px; }
.cc-divider { display: inline-block; width: ${hairline}; height: 16px; margin: 0 4px; background: ${borderL4}; }
.cc-zoom { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
.cc-zoom-reset { min-width: 48px; padding: 0 6px; color: ${labelSecondary}; font-size: 11px; font-variant-numeric: tabular-nums; box-shadow: none; }
.cc-status-meta { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.cc-lock-status { max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: ${labelSecondary}; font-size: 12px; }
.cc-popover-host {
  position: absolute; top: calc(100% + 6px); right: 0; z-index: 20; box-sizing: border-box; display: none; flex-direction: column; gap: 8px;
  width: min(420px, 100%); max-height: 360px; overflow-y: auto; padding: 12px;
  border-radius: ${radiusLg}; background: var(--dsw-menu-surface-fill, ${layer3}); box-shadow: ${elevationProminent};
}
.cc-popover { display: none; flex-direction: column; gap: 8px; }
.cc-popover-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.cc-list { display: flex; flex-direction: column; gap: 4px; }
.cc-list-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px; border-radius: ${radiusSm};
  background: ${moduleFill}; font-size: 12px; line-height: 18px;
}
.cc-list-row[data-active="true"] { background: ${active}; }
.cc-list-row[data-active="true"] .cc-list-title { font-weight: 600; }
.cc-list-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.cc-list-title { color: ${labelPrimary}; font-weight: 500; }
.cc-list-meta { color: ${labelSecondary}; font-size: 11px; }

.cc-canvas {
  position: relative; box-sizing: border-box; display: flex; align-items: center; justify-content: center; flex: 1 1 auto;
  width: 100%; min-height: 0; overflow: hidden; border-radius: ${radiusMd}; background: ${canvasBackground}; outline: none;
}
.cc-frame { display: none; width: auto; max-width: 100%; height: auto; max-height: 100%; object-fit: contain; user-select: none; transition: filter 240ms ease, transform 240ms ease, opacity 240ms ease; }
.cc-canvas[data-restarting="true"] .cc-frame { filter: blur(6px) brightness(.42); transform: scale(1.015); }
.cc-canvas-empty { margin: 24px; color: #9aa3ad; font-size: 12px; }
.cc-restart {
  position: absolute; inset: 0; z-index: 4; box-sizing: border-box; display: none; flex-direction: column; align-items: center; justify-content: center; gap: 12px;
  padding: 20px; background: ${canvasOverlayBackground}; backdrop-filter: blur(6px); color: ${canvasOverlayText}; text-align: center;
}
.cc-connecting { z-index: 3; }
.cc-restart-icon { position: relative; display: flex; align-items: center; justify-content: center; width: 56px; height: 56px; }
.cc-restart-pulse { position: absolute; inset: 0; border-radius: 999px; border: 2px solid ${business}; animation: codingnsCcPulseRing 1.8s ease-in-out infinite; }
.cc-restart-spinner { position: absolute; inset: 4px; border-radius: 999px; border: 2.5px solid rgba(255,255,255,.16); border-top-color: ${business}; animation: codingnsCcSpin 1.1s linear infinite; }
.cc-restart-title { font-size: 14px; line-height: 20px; font-weight: 500; }
.cc-restart-detail { max-width: 340px; color: rgba(243,246,250,.78); font-size: 12px; line-height: 1.45; }
.cc-restart-track { position: relative; width: 188px; height: 4px; overflow: hidden; border-radius: 999px; background: rgba(255,255,255,.14); }
.cc-restart-bar { width: 42%; height: 100%; border-radius: 999px; background: ${business}; animation: codingnsCcProgressSlide 1.35s cubic-bezier(.4,0,.2,1) infinite; }

.cc-empty {
  box-sizing: border-box; display: flex; flex-direction: column; align-items: center; justify-content: center; flex: 1 1 auto; gap: 10px;
  min-height: 300px; padding: 28px 20px; border-radius: ${radiusLg}; background: ${moduleFill}; text-align: center;
}
.cc-empty-icon { color: ${labelTertiary}; }
.cc-loading-spinner { width: 28px; height: 28px; box-sizing: border-box; border-radius: 999px; border: 2.5px solid ${borderL3}; border-top-color: ${business}; animation: codingnsCcSpin 1s linear infinite; }
.cc-empty-text { margin: 0; color: ${labelSecondary}; font-size: 13px; line-height: 20px; }
.cc-empty-actions { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 8px; margin-top: 2px; }

/* Toast and add menu */
.cc-toast {
  box-sizing: border-box; display: none; align-items: center; gap: 8px; max-width: min(480px, calc(100vw - 32px)); padding: 8px 14px;
  top: 24px; left: 50%; z-index: 10020; transform: translateX(-50%);
  border-radius: ${radiusMd}; background: var(--dsw-menu-surface-fill, ${layer3}); color: ${labelPrimary}; box-shadow: ${elevationProminent};
  font-size: 12px; line-height: 18px; cursor: pointer;
}
.cc-toast[data-tone="error"] { color: ${errorColor}; }
.cc-toast[data-tone="success"] { color: ${successColor}; }
.cc-add-wrap { position: relative; display: inline-flex; align-items: center; }
.cc-add-menu {
  position: absolute; top: calc(100% + 6px); right: 0; z-index: 40; box-sizing: border-box; display: none; flex-direction: column; gap: 2px;
  min-width: 220px; padding: 4px; border-radius: ${radiusLg}; background: var(--dsw-menu-surface-fill, ${layer3}); box-shadow: ${elevationProminent};
}
.cc-menu-item {
  box-sizing: border-box; display: flex; align-items: flex-start; gap: 8px; width: 100%; padding: 8px 10px; border: 0; border-radius: ${radiusMd};
  background: transparent; color: ${labelPrimary}; font: inherit; text-align: left; cursor: pointer; outline: none;
}
.cc-menu-item-icon { display: inline-flex; flex: 0 0 auto; margin-top: 2px; color: ${labelSecondary}; }
.cc-menu-item-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.cc-menu-item-title { font-size: 13px; line-height: 18px; font-weight: 500; }
.cc-menu-item-hint { color: ${labelSecondary}; font-size: 11px; line-height: 16px; }
@media (hover: hover) { .cc-menu-item:hover { background: ${hover}; } }

/* Dialogs: DSH modal spec */
.cc-dialog-root {
  position: fixed; inset: 0; z-index: 10000; box-sizing: border-box; display: flex; align-items: center; justify-content: center;
  padding: 16px; background: ${mask}; animation: codingnsCcFade 160ms ease;
}
.cc-dialog-root[data-layer="confirm"] { z-index: 10001; }
.cc-dialog-root[data-layer="upgrade"] { z-index: 10002; }
.cc-dialog {
  box-sizing: border-box; display: flex; flex-direction: column; gap: 12px; width: min(480px, 100%); max-height: 90vh;
  overflow-y: auto; padding: 22px 24px 20px; border-radius: ${radiusPanel}; background: ${layer2}; color: ${labelPrimary}; box-shadow: ${elevationProminent};
}
.cc-dialog-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
.cc-dialog-subtitle { margin: 0; color: ${labelSecondary}; font-size: 12px; line-height: 18px; }
.cc-dialog-footer { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
.cc-dialog-footer[data-justify="between"] { justify-content: space-between; }

/* Sidebar collapse animation */
[data-codingns-cc-modal] [data-codingns-cc-sidebar] {
  transition: width 240ms ${easeOut}, max-height 240ms ${easeOut}, padding 240ms ${easeOut}, margin-bottom 240ms ${easeOut},
    border-color 180ms ease, border-width 180ms ease, opacity 180ms ease, visibility 0s linear 0s;
}
[data-codingns-cc-modal] [data-codingns-cc-sidebar][data-collapsed="true"] {
  pointer-events: none; visibility: hidden;
  transition: width 240ms ${easeOut}, max-height 240ms ${easeOut}, padding 240ms ${easeOut}, margin-bottom 240ms ${easeOut},
    border-color 180ms ease, border-width 180ms ease, opacity 160ms ease, visibility 0s linear 240ms;
}
[data-codingns-cc-modal] [data-codingns-cc-sidebar-inner] { transition: transform 240ms ${easeOut}, opacity 180ms ease; will-change: transform, opacity; }
[data-codingns-cc-modal][data-mobile="false"] [data-codingns-cc-sidebar][data-collapsed="true"] [data-codingns-cc-sidebar-inner] { transform: translateX(-14px); opacity: 0; }
[data-codingns-cc-modal][data-mobile="true"] [data-codingns-cc-sidebar][data-collapsed="true"] [data-codingns-cc-sidebar-inner] { transform: translateY(-8px); opacity: 0; }

/* Mobile: full screen, bottom action dock */
${mobile} .cc-modal, ${mobile}.cc-modal { padding: 0; }
${mobile} .cc-window { border-radius: 0; padding: 8px 10px; }
${mobile} .cc-header { min-height: 0; padding: 0 0 8px; margin-bottom: 8px; }
${mobile} .cc-body { overflow: auto; }
${mobile} .cc-sidebar { gap: 8px; border-radius: ${radiusMd}; overflow-y: auto; }
${mobile} .cc-sidebar-inner { width: 100%; gap: 8px; }
${mobile} .cc-sidebar-head { min-height: 0; padding: 0; }
${mobile} .cc-computers { padding: 0; overflow-y: visible; }
${mobile} .cc-main { padding: 0; overflow: visible; }
${mobile} .cc-toolbar { flex-direction: column; align-items: stretch; gap: 10px; padding: 10px 10px max(10px, env(safe-area-inset-bottom)); border-radius: ${radiusMd}; }
${mobile} .cc-toolbar-left { width: 100%; justify-content: space-between; }
${mobile} .cc-toolbar-left [data-codingns-cc-control-toggle] { flex: 1 1 120px; min-height: 44px; padding: 0 16px; font-size: 14px; font-weight: 500; border-radius: ${radiusMd}; }
${mobile} .cc-status-meta { width: 100%; justify-content: flex-start; }
${mobile} .cc-quick-apps { display: contents; }
${mobile} .cc-divider, ${mobile} .cc-lock-status { display: none; }
${mobile} .cc-zoom .cc-icon-btn, ${mobile} .cc-zoom .cc-btn { min-width: 42px; min-height: 42px; height: 42px; border-radius: ${radiusMd}; font-size: 13px; }
${mobile} .cc-zoom svg { width: 18px; height: 18px; }
${mobile} .cc-toolbar-right .cc-icon-btn { width: 100%; min-width: 0; height: 44px; padding: 0 8px; border-radius: ${radiusMd}; }
${mobile} .cc-toolbar-right .cc-icon-btn svg { width: 20px; height: 20px; }
${mobile} .cc-canvas { min-height: 220px; }
${mobile} .cc-popover-host { padding: 12px; }
${mobile} .cc-dialog { padding: 18px 16px 16px; border-radius: 20px; }

@media (prefers-reduced-motion: reduce) {
  .cc-btn, .cc-icon-btn, .cc-session, .cc-layout, .cc-modal, .cc-dialog-root,
  [data-codingns-cc-modal] [data-codingns-cc-sidebar], [data-codingns-cc-modal] [data-codingns-cc-sidebar-inner] {
    transition: none !important; transform: none !important; animation: none !important;
  }
  .cc-btn[data-busy="true"] svg, .cc-icon-btn[data-busy="true"] svg { animation: none !important; }
}
`

/** 把样式表放进给定的根节点（主窗口只注入一次，弹窗都挂在主窗口里，共用这一份）。 */
export function createCloudComputerStyleElement(dom: Document): HTMLStyleElement {
  const styleEl = dom.createElement('style')
  styleEl.setAttribute(CLOUD_COMPUTER_STYLE_ATTRIBUTE, '')
  styleEl.textContent = CLOUD_COMPUTER_STYLE_CSS
  return styleEl
}
