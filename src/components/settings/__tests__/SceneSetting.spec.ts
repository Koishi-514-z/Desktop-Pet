import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SceneSetting from '@/components/settings/SceneSetting.vue'
import { useProvidersStore } from '@/stores/providers'
import { useSceneStore } from '@/stores/scene'

describe('场景设置：字幕', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    // 在组件外先创建 providers store（语言设置会用到）：在组件里创建时，挂载后会请求本地的语音服务，
    // 测试结束后才打印出的连接失败会让 vitest 报错（Vue 给出的提示不关心）
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useProvidersStore()
  })

  afterEach(() => {
    vi.restoreAllMocks()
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
