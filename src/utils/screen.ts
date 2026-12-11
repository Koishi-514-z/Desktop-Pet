// 查看屏幕（Rust 端见 src-tauri/src/screen.rs）的数据类型。调用 Rust 端的封装在宿主中（src/host/system.ts）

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
