import {
  CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH,
  type DesktopActionStep,
  type DesktopSessionInfo,
} from '../../shared/contracts/cloud-computer.js'

/** 把鼠标事件换算成图像内容区域内的 0~1 比例；黑边（letterbox）区域按边界夹紧。 */
export function computeNormalizedPoint(
  event: { readonly clientX?: number; readonly clientY?: number },
  frameImg: HTMLElement,
  canvas: HTMLElement,
): { readonly xRatio: number; readonly yRatio: number } | null {
  if (typeof event.clientX !== 'number' || typeof event.clientY !== 'number') return null
  const imgRect = typeof frameImg.getBoundingClientRect === 'function' ? frameImg.getBoundingClientRect() : undefined
  const canvasRect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : undefined
  const rect = imgRect !== undefined && imgRect.width > 0 && imgRect.height > 0 ? imgRect : canvasRect
  if (rect === undefined || rect.width <= 0 || rect.height <= 0) return null

  let contentLeft = rect.left
  let contentTop = rect.top
  let contentWidth = rect.width
  let contentHeight = rect.height
  const img = frameImg as Partial<HTMLImageElement>
  if (
    rect === imgRect &&
    typeof img.naturalWidth === 'number' &&
    typeof img.naturalHeight === 'number' &&
    img.naturalWidth > 0 &&
    img.naturalHeight > 0
  ) {
    const naturalRatio = img.naturalWidth / img.naturalHeight
    const boxRatio = rect.width / rect.height
    if (Math.abs(naturalRatio - boxRatio) > 0.001) {
      if (boxRatio > naturalRatio) {
        contentWidth = rect.height * naturalRatio
        contentLeft = rect.left + (rect.width - contentWidth) / 2
      } else {
        contentHeight = rect.width / naturalRatio
        contentTop = rect.top + (rect.height - contentHeight) / 2
      }
    }
  }

  const xRatio = clampUnit((event.clientX - contentLeft) / contentWidth)
  const yRatio = clampUnit((event.clientY - contentTop) / contentHeight)
  return { xRatio, yRatio }
}

/** 把 0~1 比例换算成远端桌面会话的像素坐标。 */
export function toSessionPoint(
  ratio: { readonly xRatio: number; readonly yRatio: number },
  session: DesktopSessionInfo | undefined,
): { readonly x: number; readonly y: number } {
  const width = session !== undefined && session.width > 0 ? session.width : CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH
  const height = session !== undefined && session.height > 0 ? session.height : CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT
  return {
    x: Math.round(ratio.xRatio * width),
    y: Math.round(ratio.yRatio * height),
  }
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, Number(value.toFixed(4))))
}

const SPECIAL_KEY_MAP: Record<string, string> = {
  Enter: 'Return',
  Escape: 'Escape',
  Backspace: 'BackSpace',
  Tab: 'Tab',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
}

/** 把浏览器键盘事件映射成云电脑桌面动作；无法映射的按键返回 null。 */
export function mapKeyboardEventToStep(event: { readonly key?: string }): DesktopActionStep | null {
  const key = event.key
  if (typeof key !== 'string' || key === '') return null
  if (key in SPECIAL_KEY_MAP) return { action: 'key', key: SPECIAL_KEY_MAP[key]! }
  if (key.length === 1) return { action: 'type', text: key }
  return null
}
