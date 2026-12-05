import type { Rect } from '@/guide/geometry'
import { center, expand } from '@/guide/geometry'

// 屏幕指引的排版：说明卡片放在目标旁边哪一侧，以及从卡片指向目标的箭头（页面坐标）

export interface Size {
  width: number
  height: number
}

export type Placement = 'below' | 'right' | 'left' | 'above'

/** 卡片与目标之间留给箭头的距离 */
export const ARROW_GAP = 56
/** 卡片离窗口边缘至少这么远 */
const MARGIN = 12
/** 箭头指到目标框外面这么远（不压住目标） */
const TARGET_PADDING = 10

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max))

/**
 * 说明卡片的位置：依次尝试放在目标的下方、右侧、左侧、上方，选第一个完整放得下的；
 * 都放不下时放在空间最大的一侧，并限制在窗口之内
 */
export function placeCallout(target: Rect, card: Size, viewport: Size): { x: number, y: number, placement: Placement } {
  const middle = center(target)
  const centeredX = clamp(middle.x - card.width / 2, MARGIN, viewport.width - card.width - MARGIN)
  const centeredY = clamp(middle.y - card.height / 2, MARGIN, viewport.height - card.height - MARGIN)
  const options: { placement: Placement, x: number, y: number, fits: boolean, space: number }[] = [
    { placement: 'below', x: centeredX, y: target.y + target.height + ARROW_GAP, fits: false, space: viewport.height - (target.y + target.height) },
    { placement: 'right', x: target.x + target.width + ARROW_GAP, y: centeredY, fits: false, space: viewport.width - (target.x + target.width) },
    { placement: 'left', x: target.x - ARROW_GAP - card.width, y: centeredY, fits: false, space: target.x },
    { placement: 'above', x: centeredX, y: target.y - ARROW_GAP - card.height, fits: false, space: target.y },
  ]
  for (const option of options) {
    option.fits = option.x >= MARGIN && option.y >= MARGIN
      && option.x + card.width <= viewport.width - MARGIN && option.y + card.height <= viewport.height - MARGIN
    if (option.fits) return { x: option.x, y: option.y, placement: option.placement }
  }
  const roomiest = options.reduce((best, option) => (option.space > best.space ? option : best))
  return {
    x: clamp(roomiest.x, MARGIN, viewport.width - card.width - MARGIN),
    y: clamp(roomiest.y, MARGIN, viewport.height - card.height - MARGIN),
    placement: roomiest.placement,
  }
}

/** 离 point 最近的、在矩形范围内的点（point 在矩形外时就是矩形边上的点） */
function nearestPoint(point: { x: number, y: number }, rect: Rect) {
  return { x: clamp(point.x, rect.x, rect.x + rect.width), y: clamp(point.y, rect.y, rect.y + rect.height) }
}

export interface Arrow {
  /** SVG 路径：从卡片弯向目标的二次曲线 */
  path: string
  /** 箭头尖端的三角形 */
  head: string
}

/** 从卡片指向目标的箭头：起点在卡片边上离目标最近的地方，终点停在目标框外面一点，略微弯曲 */
export function arrowBetween(card: Rect, target: Rect, headSize = 16): Arrow {
  const padded = expand(target, TARGET_PADDING)
  const start = nearestPoint(center(padded), card)
  const end = nearestPoint(start, padded)
  const dx = end.x - start.x
  const dy = end.y - start.y
  const length = Math.hypot(dx, dy) || 1
  // 控制点：在连线中点向一侧偏出一点，箭头微微弯曲
  const bend = Math.min(40, length * 0.2)
  const control = { x: (start.x + end.x) / 2 - (dy / length) * bend, y: (start.y + end.y) / 2 + (dx / length) * bend }
  // 箭头的方向：曲线在终点处的切线方向（从控制点指向终点）
  const angle = Math.atan2(end.y - control.y, end.x - control.x)
  const point = (distance: number, offset: number) => ({
    x: end.x - Math.cos(angle) * distance - Math.sin(angle) * offset,
    y: end.y - Math.sin(angle) * distance + Math.cos(angle) * offset,
  })
  const left = point(headSize, headSize * 0.55)
  const right = point(headSize, -headSize * 0.55)
  // 曲线停在箭头的底边，免得线头从箭头尖端穿出来
  const base = point(headSize * 0.8, 0)
  const round = (value: number) => Math.round(value * 10) / 10
  return {
    path: `M ${round(start.x)} ${round(start.y)} Q ${round(control.x)} ${round(control.y)} ${round(base.x)} ${round(base.y)}`,
    head: `${round(end.x)},${round(end.y)} ${round(left.x)},${round(left.y)} ${round(right.x)},${round(right.y)}`,
  }
}
