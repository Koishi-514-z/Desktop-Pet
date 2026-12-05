import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import SceneSetting from '@/components/settings/SceneSetting.vue'
import { useSceneStore } from '@/stores/scene'

describe('场景设置：字幕', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  it('可以选择一直显示；再选一个秒数就改回说完后按时间隐藏；恢复默认时改回 5 秒', async () => {
    const wrapper = mount(SceneSetting)
    const scene = useSceneStore()
    const chip = (label: string) => wrapper.findAll('.fps-chip').find((item) => item.text() === label)!
    expect(chip('5 秒').classes()).toContain('active')
    expect(chip('一直显示').classes()).not.toContain('active')

    await chip('一直显示').trigger('click')
    expect(scene.subtitleNeverHide).toBe(true)
    expect(chip('一直显示').classes()).toContain('active')
    expect(chip('5 秒').classes()).not.toContain('active')

    await chip('10 秒').trigger('click')
    expect(scene.subtitleNeverHide).toBe(false)
    expect(scene.subtitleHideDelay).toBe(10)
    expect(chip('10 秒').classes()).toContain('active')
    expect(chip('一直显示').classes()).not.toContain('active')

    await chip('一直显示').trigger('click')
    scene.resetToDefault()
    expect(scene.subtitleNeverHide).toBe(false)
    expect(scene.subtitleHideDelay).toBe(5)
  })
})
