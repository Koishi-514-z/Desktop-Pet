import type { Rect } from '@/guide/geometry'
import type { GuideAction } from '@/guide/plan'

// 屏幕指引的类型：画在屏幕上的标注（见 stores/guide.ts），Agent 进程中也可以使用

/** 屏幕上标出的一步 */
export interface GuideMarker {
  /** 第几步，从 1 开始 */
  number: number
  instruction: string
  action: GuideAction
  /** 要输入的文字 */
  text?: string
  /** 在桌宠窗口中的位置（页面坐标）；没有找到、或者不在桌宠所在的显示器上时为 null */
  rect: Rect | null
}

export interface ScreenGuide {
  id: string
  goal: string
  /** 窗口的名称 */
  window: string
  steps: GuideMarker[]
  note: string
  createdAt: number
}
