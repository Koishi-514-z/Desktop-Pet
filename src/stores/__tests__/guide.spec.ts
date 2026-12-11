import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

// 桌宠窗口中可以穿透鼠标的区域换成模拟的
const desktop = vi.hoisted(() => ({ regions: [] as unknown[] }))
vi.mock('@/composables/desktop', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/composables/desktop')>(),
  setPassthroughRegions: (regions: unknown[]) => {
    desktop.regions = regions
  },
}))

import { GUIDE_DURATION, useGuideStore } from '@/stores/guide'
import { useSceneStore } from '@/stores/scene'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  desktop.regions = []
})

afterEach(() => {
  vi.useRealTimers()
})

describe('标注的显示', () => {
  const guide = (rect: { x: number, y: number, width: number, height: number }) => ({
    id: 'g', goal: '…', window: '设置', note: '', createdAt: 0,
    steps: [{ number: 1, instruction: '点击「应用」', action: 'click' as const, rect }],
  })

  it('要操作的位置穿透鼠标，标注消失后恢复', async () => {
    const store = useGuideStore()
    const shown = guide({ x: 100, y: 100, width: 50, height: 30 })
    store.show(shown)
    await nextTick()
    expect(desktop.regions).toEqual([shown.steps[0]!.rect])
    store.dismiss()
    await nextTick()
    expect(store.current).toBeNull()
    expect(desktop.regions).toEqual([])
  })

  it('对话面板挡住了要操作的位置时暂时收起，标注消失后重新打开', () => {
    const scene = useSceneStore()
    scene.interactiveAreaState.visible = true
    scene.interactiveAreaState.position = { x: 700, y: 200 }
    scene.chatPanelSize = { width: 760, height: 880 }
    const store = useGuideStore()

    store.show(guide({ x: 100, y: 100, width: 50, height: 30 }))
    expect(scene.interactiveAreaState.visible).toBe(true)
    store.show(guide({ x: 800, y: 300, width: 50, height: 30 }))
    expect(scene.interactiveAreaState.visible).toBe(false)
    store.dismiss()
    expect(scene.interactiveAreaState.visible).toBe(true)
    expect(desktop.regions).toEqual([])
  })

  it(`${GUIDE_DURATION / 60_000} 分钟后自动消失`, () => {
    vi.useFakeTimers()
    const store = useGuideStore()
    store.show(guide({ x: 100, y: 100, width: 50, height: 30 }))
    vi.advanceTimersByTime(GUIDE_DURATION - 1)
    expect(store.current).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(store.current).toBeNull()
  })
})
