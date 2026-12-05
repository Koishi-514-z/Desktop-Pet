/**
 * 屏幕指引中的坐标换算。用到三种坐标：
 * - 屏幕坐标：物理像素（窗口的位置、UI Automation 元素、文字识别的结果都用它）；
 * - 截图中的位置：截图缩小过时与屏幕坐标成比例，模型给出的是 0～1000 的相对坐标；
 * - 页面坐标：桌宠窗口中的 CSS 像素，标注画在这里。
 */

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** 0～1000 的相对坐标：左、上、右、下 */
export type NormalizedBox = [number, number, number, number]

export const NORMALIZED = 1000

export function center(rect: Rect): { x: number, y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

export function area(rect: Rect): number {
  return Math.max(0, rect.width) * Math.max(0, rect.height)
}

export function intersection(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null
}

/** a 有多大比例落在 b 里 */
export function coveredRatio(a: Rect, b: Rect): number {
  const overlap = intersection(a, b)
  return overlap && area(a) > 0 ? area(overlap) / area(a) : 0
}

export function expand(rect: Rect, margin: number): Rect {
  return { x: rect.x - margin, y: rect.y - margin, width: rect.width + margin * 2, height: rect.height + margin * 2 }
}

/** 截图中的相对坐标 → 屏幕坐标 */
export function normalizedToScreen(box: NormalizedBox, window: Rect): Rect {
  const [left, top, right, bottom] = box
  return {
    x: window.x + (left / NORMALIZED) * window.width,
    y: window.y + (top / NORMALIZED) * window.height,
    width: ((right - left) / NORMALIZED) * window.width,
    height: ((bottom - top) / NORMALIZED) * window.height,
  }
}

/** 屏幕坐标 → 截图中的像素位置（截图覆盖的范围就是窗口，可能缩小过） */
export function screenToImage(rect: Rect, window: Rect, image: { width: number, height: number }): Rect {
  const scaleX = image.width / Math.max(1, window.width)
  const scaleY = image.height / Math.max(1, window.height)
  return { x: (rect.x - window.x) * scaleX, y: (rect.y - window.y) * scaleY, width: rect.width * scaleX, height: rect.height * scaleY }
}

/** 屏幕坐标 → 桌宠窗口中的页面坐标 */
export function screenToPage(rect: Rect, geometry: { x: number, y: number, scale: number }): Rect {
  return {
    x: (rect.x - geometry.x) / geometry.scale,
    y: (rect.y - geometry.y) / geometry.scale,
    width: rect.width / geometry.scale,
    height: rect.height / geometry.scale,
  }
}

/** 相对坐标的框：整理成左上到右下、限制在 0～1000 之内；太小或无效时返回 null */
export function normalizeBox(value: unknown): NormalizedBox | null {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((item) => typeof item === 'number' && Number.isFinite(item))) return null
  const clamp = (item: number) => Math.min(NORMALIZED, Math.max(0, item))
  const [a, b, c, d] = (value as number[]).map(clamp) as NormalizedBox
  const box: NormalizedBox = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]
  return box[2] - box[0] >= 2 && box[3] - box[1] >= 2 ? box : null
}
