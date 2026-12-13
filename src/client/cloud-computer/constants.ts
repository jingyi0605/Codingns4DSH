export const DEFAULT_POLL_INTERVAL_MS = 2_500
export const DEFAULT_PNG_POLL_INTERVAL_MS = 1_000
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
export const FEEDBACK_AUTO_CLEAR_MS = 2_600
export const ERROR_TOAST_AUTO_CLEAR_MS = 5_000
export const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3] as const
export const SVG_NS = 'http://www.w3.org/2000/svg'

/** 桌面侧栏在桌面端的固定宽度；折叠时收到 0。 */
export const SIDEBAR_WIDTH_PX = 210

/** 弹层层级：主窗口 < 表单弹窗 < 确认弹窗 < 升级弹窗 < 全局提示。 */
export const Z_INDEX = {
  modal: 9999,
  formDialog: 10000,
  confirmDialog: 10001,
  upgradeDialog: 10002,
  toast: 10020,
} as const
