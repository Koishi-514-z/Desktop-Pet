import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

// 当作在桌面应用中运行，Rust 端的命令与通知换成模拟的
const tauri = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn<(command: string, args?: unknown) => Promise<void>>(async () => {}),
}))
vi.mock('@/composables/desktop', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/composables/desktop')>(),
  isTauri: true,
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    tauri.listeners.set(name, handler)
    return () => {}
  },
}))

import { DEFAULT_TOGGLE_SHORTCUT, useSceneStore } from '@/stores/scene'

const notify = (payload: 'toggle' | 'show') => tauri.listeners.get('model-visibility')!({ payload })

beforeEach(() => {
  localStorage.clear()
  tauri.listeners.clear()
  tauri.invoke.mockClear()
  setActivePinia(createPinia())
})

describe('显示 / 隐藏模型', () => {
  it('快捷键只切换模型，打开着的对话框、设置框不受影响', () => {
    const scene = useSceneStore()
    expect(tauri.invoke).toHaveBeenCalledWith('set_toggle_shortcut', { shortcut: DEFAULT_TOGGLE_SHORTCUT })
    scene.interactiveAreaState.visible = true
    scene.settingBoxState.visible = true
    expect(scene.modelVisible).toBe(true)

    notify('toggle')
    expect(scene.modelVisible).toBe(false)
    expect(scene.interactiveAreaState.visible).toBe(true)
    expect(scene.settingBoxState.visible).toBe(true)

    notify('toggle')
    expect(scene.modelVisible).toBe(true)
  })

  it('从托盘重新显示全部界面时，恢复被快捷键隐藏的模型；本来就显示着时不变', () => {
    const scene = useSceneStore()
    notify('toggle')
    notify('show')
    expect(scene.modelVisible).toBe(true)

    notify('show')
    expect(scene.modelVisible).toBe(true)
  })

  it('不保存隐藏的状态：重新启动后模型照常显示', async () => {
    useSceneStore()
    notify('toggle')
    // 保存到 localStorage 是异步的：等写完再重新创建
    await nextTick()
    setActivePinia(createPinia())
    expect(useSceneStore().modelVisible).toBe(true)
  })
})
