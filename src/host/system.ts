import type { AppsHost, DiagnosticsHost, GuideHost, ScreenHost } from '@/agent/host'
import type { AppWindow, InstalledApp, Monitor } from '@/utils/apps'
import type { SystemSnapshot } from '@/utils/diagnostics'
import type { WindowInfo, WindowInspection } from '@/utils/screen'
import { invoke } from '@tauri-apps/api/core'
import { isTauri, pageGeometry } from '@/composables/desktop'
import { cropImage, drawMarks } from '@/guide/canvas'
import { useGuideStore } from '@/stores/guide'

// 屏幕、窗口与系统状态：调用 Rust 端的命令（只能在桌面应用中使用）；屏幕指引的标注画在桌宠的窗口中

function ensureDesktop(message: string) {
  if (!isTauri) throw new Error(message)
}

const SCREEN_UNAVAILABLE = '查看屏幕需要在桌面应用中使用，可以直接把截图粘贴到对话框中'

/** 见 src-tauri/src/screen.rs */
export const screenHost: ScreenHost = {
  targetWindow: async () => {
    ensureDesktop(SCREEN_UNAVAILABLE)
    return invoke<WindowInfo | null>('get_target_window')
  },
  capture: async (windowId) => {
    ensureDesktop(SCREEN_UNAVAILABLE)
    return invoke<string>('capture_window', { id: windowId })
  },
  inspect: async (windowId) => {
    ensureDesktop(SCREEN_UNAVAILABLE)
    return invoke<WindowInspection>('inspect_window', { id: windowId })
  },
}

const APPS_UNAVAILABLE = '管理应用与窗口需要在桌面应用中使用'

/** 见 src-tauri/src/apps.rs */
export const appsHost: AppsHost = {
  listWindows: async () => {
    ensureDesktop(APPS_UNAVAILABLE)
    return invoke<{ windows: AppWindow[], monitors: Monitor[] }>('apps_list_windows')
  },
  listInstalled: async () => {
    ensureDesktop(APPS_UNAVAILABLE)
    return invoke<InstalledApp[]>('apps_list_installed')
  },
  launch: async (appId) => {
    ensureDesktop(APPS_UNAVAILABLE)
    await invoke('apps_launch', { appId })
  },
  windowAction: async (windowId, action) => {
    ensureDesktop(APPS_UNAVAILABLE)
    await invoke('apps_window_action', { id: windowId, action })
  },
  setWindowRects: async (rects) => {
    ensureDesktop(APPS_UNAVAILABLE)
    await invoke('apps_set_window_rects', { rects })
  },
}

/** 见 src-tauri/src/diagnostics.rs */
export const diagnosticsHost: DiagnosticsHost = {
  snapshot: async () => {
    ensureDesktop('系统诊断需要在桌面应用中使用')
    return invoke<SystemSnapshot>('diagnostics_snapshot')
  },
}

export const guideHost: GuideHost = {
  drawMarks: (image, marks, window) => drawMarks(image, marks, window),
  crop: (image, box) => cropImage(image, box),
  overlay: async () => ({
    geometry: await pageGeometry(),
    viewport: { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight },
  }),
  show: (guide) => useGuideStore().show(guide),
  dismiss: () => useGuideStore().dismiss(),
}
