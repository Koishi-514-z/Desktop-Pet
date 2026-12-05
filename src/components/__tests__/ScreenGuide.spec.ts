import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const chat = vi.hoisted(() => ({ sent: [] as unknown[][] }))
vi.mock('@/stores/chat', () => ({
  useChatStore: () => ({ sendMessage: async (...args: unknown[]) => chat.sent.push(args) }),
}))

import { GUIDE_SKILL_ID, NEXT_STEP_MESSAGE } from '@/agent/skills/guide'
import ScreenGuide from '@/components/ScreenGuide.vue'
import { useGuideStore } from '@/stores/guide'

beforeEach(() => {
  setActivePinia(createPinia())
  chat.sent = []
  Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true })
  Object.defineProperty(window, 'innerHeight', { value: 1040, configurable: true })
})

function showGuide() {
  useGuideStore().show({
    id: 'g',
    goal: '关闭开机自启',
    window: '设置',
    note: '改完要重启才生效',
    createdAt: 0,
    steps: [
      { number: 1, instruction: '点击左侧的「应用」', action: 'click', rect: { x: 900, y: 100, width: 80, height: 30 } },
      { number: 2, instruction: '在搜索框中输入', action: 'type', text: '微信', rect: { x: 400, y: 500, width: 200, height: 30 } },
      { number: 3, instruction: '打开「启动」', action: 'click', rect: null },
    ],
  })
}

describe('屏幕上的标注', () => {
  it('没有指引时什么都不显示', () => {
    expect(mount(ScreenGuide).find('.screen-guide').exists()).toBe(false)
  })

  it('标出的位置画高亮框与编号，第一步连着箭头；没有标出的步骤在卡片中注明', async () => {
    const wrapper = mount(ScreenGuide)
    showGuide()
    await nextTick()

    const targets = wrapper.findAll('.guide-target')
    expect(targets.map((target) => target.text())).toEqual(['1', '2'])
    // 高亮框比元素大一圈
    expect(targets[0]!.attributes('style')).toContain('left: 895px; top: 95px; width: 90px; height: 40px;')
    expect(targets[0]!.classes()).toContain('primary')
    expect(wrapper.find('.guide-arrow path').attributes('d')).toMatch(/^M /)

    const steps = wrapper.findAll('.guide-steps li')
    expect(steps.map((step) => step.text())).toEqual(['1点击左侧的「应用」', '2在搜索框中输入 微信', '3打开「启动」 （没有在这块屏幕上标出）'])
    expect(wrapper.get('.guide-note').text()).toBe('改完要重启才生效')
  })

  it('「知道了」关掉标注；「做好了，下一步」让桌宠再看一次屏幕', async () => {
    const wrapper = mount(ScreenGuide)
    showGuide()
    await nextTick()
    await wrapper.findAll('.guide-button').find((button) => button.text() === '知道了')!.trigger('click')
    expect(useGuideStore().current).toBeNull()

    showGuide()
    await nextTick()
    await wrapper.get('.guide-button.primary').trigger('click')
    expect(useGuideStore().current).toBeNull()
    expect(chat.sent).toEqual([[NEXT_STEP_MESSAGE, { requestedSkills: [GUIDE_SKILL_ID] }]])
  })
})
