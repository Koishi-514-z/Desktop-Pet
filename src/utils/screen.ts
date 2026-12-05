import { invoke } from '@tauri-apps/api/core'
import { isTauri } from '@/composables/desktop'

/** 可以截取的窗口。位置与大小为屏幕上的物理像素，与截图的范围一致 */
export interface WindowInfo {
  id: number
  title: string
  appName: string
  x: number
  y: number
  width: number
  height: number
}

/** 窗口中可以操作的界面元素（UI Automation），位置为屏幕上的物理像素 */
export interface UiElement {
  name: string
  /** 控件类型，如「按钮」「菜单项」 */
  kind: string
  x: number
  y: number
  width: number
  height: number
  enabled: boolean
}

/** 截图中识别出的一段文字，位置为屏幕上的物理像素 */
export interface TextLine {
  text: string
  x: number
  y: number
  width: number
  height: number
}

/** 屏幕指引需要的窗口信息：截图、界面元素与文字。截图覆盖的范围就是 x、y、width、height */
export interface WindowInspection {
  /** PNG 图片的 data URL（较大的窗口会缩小） */
  image: string
  x: number
  y: number
  width: number
  height: number
  elements: UiElement[]
  texts: TextLine[]
}

function ensureDesktop() {
  if (!isTauri) throw new Error('查看屏幕需要在桌面应用中使用，可以直接把截图粘贴到对话框中')
}

/** 获取截图的目标窗口：用户最近使用的、不属于桌宠的窗口；找不到时返回 null */
export async function getTargetWindow(): Promise<WindowInfo | null> {
  ensureDesktop()
  return invoke<WindowInfo | null>('get_target_window')
}

/** 截取指定窗口，返回 PNG 图片的 data URL */
export async function captureWindow(id: number): Promise<string> {
  ensureDesktop()
  return invoke<string>('capture_window', { id })
}

/** 截取窗口，并找出其中可以操作的界面元素与每一段文字（屏幕指引使用） */
export async function inspectWindow(id: number): Promise<WindowInspection> {
  ensureDesktop()
  return invoke<WindowInspection>('inspect_window', { id })
}
