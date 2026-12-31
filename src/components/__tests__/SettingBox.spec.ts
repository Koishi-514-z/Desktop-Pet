import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

// 各设置页用替身代替（这里只看页签与切换）：不加载它们用到的 Live2D 运行时、本地服务等
const { page } = vi.hoisted(() => ({ page: (name: string) => ({ default: { name, render: () => null } }) }))
vi.mock('@/components/settings/ProviderSetting.vue', () => page('ProviderSetting'))
vi.mock('@/components/settings/ModelSetting.vue', () => page('ModelSetting'))
vi.mock('@/components/settings/Live2dSetting.vue', () => page('Live2dSetting'))
vi.mock('@/components/settings/PersonaSetting.vue', () => page('PersonaSetting'))
vi.mock('@/components/settings/CharacterSetting.vue', () => page('CharacterSetting'))
vi.mock('@/components/settings/SceneSetting.vue', () => page('SceneSetting'))
vi.mock('@/components/settings/AgentSetting.vue', () => page('AgentSetting'))
vi.mock('@/components/settings/MemorySetting.vue', () => page('MemorySetting'))
vi.mock('@/components/settings/KnowledgeSetting.vue', () => page('KnowledgeSetting'))
vi.mock('@/components/settings/ProactiveSetting.vue', () => page('ProactiveSetting'))
vi.mock('@/components/settings/ToolSetting.vue', () => page('ToolSetting'))
vi.mock('@/components/settings/UsageSetting.vue', () => page('UsageSetting'))
vi.mock('@/components/settings/TaskSetting.vue', () => page('TaskSetting'))
vi.mock('@/components/settings/ScheduleSetting.vue', () => page('ScheduleSetting'))
vi.mock('@/components/settings/FavoriteSetting.vue', () => page('FavoriteSetting'))

import SettingBox from '@/components/SettingBox.vue'
import { SETTING_TAB_GROUPS, SETTING_TABS } from '@/components/settings/tabs'
import { useTasksStore } from '@/stores/tasks'

function mountSettings() {
  return mount(SettingBox, { attachTo: document.body })
}

function tasksTab(wrapper: ReturnType<typeof mountSettings>) {
  return wrapper.get('.settings-tab[data-tab="tasks"]')
}

function activeTabId(wrapper: ReturnType<typeof mountSettings>) {
  return wrapper.get('.settings-tab.active').attributes('data-tab')
}

// 每个页签对应的设置页
const PAGE_OF: Record<string, string> = {
  provider: 'ProviderSetting',
  models: 'ModelSetting',
  agent: 'AgentSetting',
  tools: 'ToolSetting',
  persona: 'PersonaSetting',
  character: 'CharacterSetting',
  live2d: 'Live2dSetting',
  memory: 'MemorySetting',
  knowledge: 'KnowledgeSetting',
  proactive: 'ProactiveSetting',
  tasks: 'TaskSetting',
  schedules: 'ScheduleSetting',
  favorites: 'FavoriteSetting',
  scene: 'SceneSetting',
  usage: 'UsageSetting',
}

describe('设置面板的页签', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('按分组显示页签，每个页签都有图标，点开显示对应的设置页', async () => {
    const wrapper = mountSettings()
    expect(wrapper.findAll('.tab-group-title').map((title) => title.text())).toEqual(SETTING_TAB_GROUPS.map((group) => group.title))
    expect(wrapper.findAll('.settings-tab').map((tab) => tab.attributes('data-tab'))).toEqual(SETTING_TABS.map((tab) => tab.id))

    for (const tab of SETTING_TABS) {
      const button = wrapper.get(`.settings-tab[data-tab="${tab.id}"]`)
      expect(button.find('.tab-icon path').exists()).toBe(true)
      await button.trigger('click')
      expect(button.attributes('aria-selected')).toBe('true')
      expect(wrapper.findComponent({ name: PAGE_OF[tab.id] }).exists()).toBe(true)
    }
    expect(Object.keys(PAGE_OF)).toHaveLength(SETTING_TABS.length)
  })

  it('标题栏显示当前页名和说明', async () => {
    const wrapper = mountSettings()
    expect(wrapper.get('.settings-tab.active').text()).toBe('服务商')
    expect(wrapper.get('.header-current').text()).toBe('服务商')

    await wrapper.get('.settings-tab[data-tab="memory"]').trigger('click')
    const memory = SETTING_TABS.find((tab) => tab.id === 'memory')!
    expect(wrapper.get('.header-current').text()).toBe('记忆')
    expect(wrapper.get('.header-desc').text()).toBe(memory.desc)
  })

  it('上下方向键、Home、End 切换页签，焦点跟着走', async () => {
    const wrapper = mountSettings()
    const nav = wrapper.get('.settings-tabs')
    // 只有选中的页签能用 Tab 键聚焦
    expect(wrapper.findAll('.settings-tab[tabindex="0"]').map((tab) => tab.attributes('data-tab'))).toEqual(['provider'])

    await nav.trigger('keydown', { key: 'ArrowDown' })
    await nextTick()
    expect(activeTabId(wrapper)).toBe(SETTING_TABS[1]!.id)
    expect((document.activeElement as HTMLElement).dataset.tab).toBe(SETTING_TABS[1]!.id)

    await nav.trigger('keydown', { key: 'End' })
    expect(activeTabId(wrapper)).toBe(SETTING_TABS.at(-1)!.id)
    await nav.trigger('keydown', { key: 'ArrowDown' })
    expect(activeTabId(wrapper)).toBe(SETTING_TABS[0]!.id)
    await nav.trigger('keydown', { key: 'ArrowUp' })
    expect(activeTabId(wrapper)).toBe(SETTING_TABS.at(-1)!.id)
    await nav.trigger('keydown', { key: 'Home' })
    expect(activeTabId(wrapper)).toBe(SETTING_TABS[0]!.id)

    // 其他按键不处理
    await nav.trigger('keydown', { key: 'a' })
    expect(activeTabId(wrapper)).toBe(SETTING_TABS[0]!.id)
  })

  it('点关闭按钮收起面板', async () => {
    const wrapper = mountSettings()
    const { useSceneStore } = await import('@/stores/scene')
    const scene = useSceneStore()
    scene.settingBoxState.visible = true
    await nextTick()

    await wrapper.get('.close-button').trigger('pointerdown')
    await wrapper.get('.close-button').trigger('click')
    expect(scene.settingBoxState.visible).toBe(false)
  })
})

describe('设置面板中的待办', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('有「待办」页签，点开后显示待办', async () => {
    const wrapper = mountSettings()
    expect(wrapper.findComponent({ name: 'TaskSetting' }).exists()).toBe(false)

    await tasksTab(wrapper).trigger('click')
    expect(tasksTab(wrapper).classes()).toContain('active')
    expect(wrapper.findComponent({ name: 'TaskSetting' }).exists()).toBe(true)
  })

  it('页签上显示未完成的待办数量，有逾期的为红色', async () => {
    const wrapper = mountSettings()
    expect(tasksTab(wrapper).find('.tab-badge').exists()).toBe(false)

    const tasks = useTasksStore()
    tasks.createTask({ title: '写周报' })
    await nextTick()
    expect(tasksTab(wrapper).get('.tab-badge').text()).toBe('1')
    expect(tasksTab(wrapper).get('.tab-badge').classes()).not.toContain('alert')

    tasks.createTask({ title: '交作业', due: Date.now() - 60_000, dueHasTime: true })
    await nextTick()
    expect(tasksTab(wrapper).get('.tab-badge').text()).toBe('2')
    expect(tasksTab(wrapper).get('.tab-badge').classes()).toContain('alert')
  })
})
