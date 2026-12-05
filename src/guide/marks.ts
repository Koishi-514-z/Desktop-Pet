import type { Rect } from '@/guide/geometry'
import type { WindowInspection } from '@/utils/screen'
import { coveredRatio } from '@/guide/geometry'

/**
 * 截图中编号标出的位置（Set-of-Mark）：UI Automation 找到的界面元素，以及文字识别找到的、不在这些元素里的文字。
 * 模型按编号选出要操作的位置，标注就能准确地画在元素上，不需要模型估计坐标
 */
export interface Mark {
  /** 编号，从 1 开始 */
  id: number
  /** 类型，如「按钮」「菜单项」「文字」 */
  kind: string
  /** 元素的名称或文字，可能为空（如没有文字的图标按钮） */
  name: string
  /** 屏幕坐标（物理像素） */
  rect: Rect
  /** element：UI Automation 找到的界面元素；text：识别出的文字 */
  source: 'element' | 'text'
}

/** 最多编号多少个位置 */
export const MAX_MARKS = 150
/** 文字有这么大比例落在某个界面元素里时，就是这个元素上的文字，不再单独编号 */
const COVERED = 0.6
/** 同一行：上边相差不超过这么多（物理像素）时，按从左到右排列 */
const ROW_TOLERANCE = 8

function toRect(item: { x: number, y: number, width: number, height: number }): Rect {
  return { x: item.x, y: item.y, width: item.width, height: item.height }
}

/** 按阅读顺序排列：从上到下，同一行中从左到右 */
function readingOrder(a: Rect, b: Rect): number {
  return Math.abs(a.y - b.y) <= ROW_TOLERANCE ? a.x - b.x : a.y - b.y
}

export function buildMarks(inspection: Pick<WindowInspection, 'elements' | 'texts'>, limit = MAX_MARKS): Mark[] {
  const elements = inspection.elements.map((element) => ({ kind: element.kind, name: element.name, rect: toRect(element), source: 'element' as const }))
  const texts = inspection.texts
    .map((line) => ({ kind: '文字', name: line.text, rect: toRect(line), source: 'text' as const }))
    .filter((text) => !elements.some((element) => coveredRatio(text.rect, element.rect) >= COVERED))
  return [...elements, ...texts]
    .slice(0, limit)
    .sort((a, b) => readingOrder(a.rect, b.rect))
    .map((mark, index) => ({ ...mark, id: index + 1 }))
}

/** 交给模型的编号列表：「[3] 按钮「设置」」 */
export function describeMarks(marks: Mark[]): string {
  return marks.map((mark) => `[${mark.id}] ${mark.kind}${mark.name ? `「${mark.name}」` : '（没有文字）'}`).join('\n')
}
