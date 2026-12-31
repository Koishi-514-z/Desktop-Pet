import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, onMounted, ref, watch } from 'vue'
import { isTauri } from '@/composables/desktop'
import type { PanelSize } from '@/utils/panel-resize'

export interface BoxState {
  visible: boolean
  position: { x: number, y: number }
}

// 对话框、设置框的默认尺寸与最小尺寸（拖动边、角可以调整，窗口较小时自动收缩）
export const DEFAULT_CHAT_PANEL_SIZE: PanelSize = { width: 760, height: 880 }
export const MIN_CHAT_PANEL_SIZE: PanelSize = { width: 420, height: 460 }
export const DEFAULT_SETTING_PANEL_SIZE: PanelSize = { width: 640, height: 720 }
export const MIN_SETTING_PANEL_SIZE: PanelSize = { width: 480, height: 400 }

/** 悬浮球停靠的位置：靠在窗口的哪一边，以及球心在窗口高度上的比例（0 为顶端，1 为底端；窗口大小变化后仍在相近的位置） */
export interface DockPosition {
  side: 'left' | 'right'
  y: number
}

// 悬浮球默认停在右边、靠近底部
export const DEFAULT_DOCK_POSITION: DockPosition = { side: 'right', y: 0.9 }

// 显示 / 隐藏 Live2D 模型的默认快捷键（格式见 ShortcutRecorder）
export const DEFAULT_TOGGLE_SHORTCUT = 'Ctrl+Alt+KeyS'

export const useSceneStore = defineStore('scene', () => {
  const resolution = useLocalStorage('settings/scene/resolution', 3)
  const maxFPS = useLocalStorage('settings/scene/maxFPS', 180)
  // 语音播放音量（0~1），即桌宠说话时的音量
  const playbackVolume = useLocalStorage('settings/scene/playbackVolume', 1)
  // 动作音量（0~1），即播放动作时模型自带的声音（model3.json 中动作的 Sound）的音量
  const motionVolume = useLocalStorage('settings/scene/motionVolume', 1)
  // 是否在屏幕底部显示字幕（桌宠说话时显示）
  const showSubtitle = useLocalStorage('settings/scene/showSubtitle', true)
  // 桌宠说完后，字幕再保留多少秒后自动隐藏
  const subtitleHideDelay = useLocalStorage('settings/scene/subtitleHideDelay', 5)
  // 字幕一直显示、不自动隐藏（此时 subtitleHideDelay 不起作用）
  const subtitleNeverHide = useLocalStorage('settings/scene/subtitleNeverHide', false)

  // 是否显示 Live2D 模型：由快捷键切换，对话框、字幕、悬浮球等其他界面不受影响。
  // 不保存，重新启动后总是显示。托盘的「显示 / 隐藏」是整个窗口，由 Rust 端处理，重新显示时模型也一起恢复
  const modelVisible = ref(true)

  // 显示 / 隐藏模型的全局快捷键
  const toggleShortcut = useLocalStorage('settings/scene/toggleShortcut', DEFAULT_TOGGLE_SHORTCUT)
  // 注册快捷键失败时的错误信息（如已被其他程序或桌宠的其他功能占用）
  const toggleShortcutError = ref('')

  // 快捷键由 Rust 端注册（浏览器中没有全局快捷键），按下时通知页面；改变时注销旧的、注册新的
  if (isTauri) {
    listen<'toggle' | 'show'>('model-visibility', ({ payload }) => {
      modelVisible.value = payload === 'show' || !modelVisible.value
    }).catch((error) => console.error('无法接收显示 / 隐藏模型的通知', error))

    watch(toggleShortcut, async (shortcut) => {
      try {
        await invoke('set_toggle_shortcut', { shortcut })
        toggleShortcutError.value = ''
      }
      catch (error) {
        toggleShortcutError.value = String(error)
      }
    }, { immediate: true })
  }

  // 对话框、设置框的尺寸：用户拖动边、角调整后记住
  const chatPanelSize = useLocalStorage<PanelSize>('settings/scene/chatPanelSize', { ...DEFAULT_CHAT_PANEL_SIZE }, { mergeDefaults: true })
  const settingPanelSize = useLocalStorage<PanelSize>('settings/scene/settingPanelSize', { ...DEFAULT_SETTING_PANEL_SIZE }, { mergeDefaults: true })

  // 悬浮球的位置：用户拖动后记住
  const dockPosition = useLocalStorage<DockPosition>('settings/scene/dockPosition', { ...DEFAULT_DOCK_POSITION }, { mergeDefaults: true })

  const interactiveAreaState = ref<BoxState>({ visible: false, position: { x: 0, y: 0 } })
  const settingBoxState = ref<BoxState>({ visible: false, position: { x: 0, y: 0 } })

  function resetToDefault() {
    resolution.value = 3
    maxFPS.value = 180
    playbackVolume.value = 1
    motionVolume.value = 1
    showSubtitle.value = true
    subtitleHideDelay.value = 5
    subtitleNeverHide.value = false
    toggleShortcut.value = DEFAULT_TOGGLE_SHORTCUT
    chatPanelSize.value = { ...DEFAULT_CHAT_PANEL_SIZE }
    settingPanelSize.value = { ...DEFAULT_SETTING_PANEL_SIZE }
    dockPosition.value = { ...DEFAULT_DOCK_POSITION }
  }

  return {
    resolution,
    maxFPS,
    playbackVolume,
    motionVolume,
    showSubtitle,
    subtitleHideDelay,
    subtitleNeverHide,
    modelVisible,
    toggleShortcut,
    toggleShortcutError,
    chatPanelSize,
    settingPanelSize,
    dockPosition,
    interactiveAreaState,
    settingBoxState,
    resetToDefault,
  }
})