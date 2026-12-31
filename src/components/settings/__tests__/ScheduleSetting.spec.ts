import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, reactive } from 'vue'

// 对话只用到会话列表与切换会话
const { chat } = vi.hoisted(() => ({ chat: { store: null as unknown } }))
vi.mock('@/stores/chat', () => ({ useChatStore: () => chat.store }))

import ScheduleSetting from '@/components/settings/ScheduleSetting.vue'
import { buildRule } from '@/schedules/model'
import { useAgentStore } from '@/stores/agent'
import { useSceneStore } from '@/stores/scene'
import { useSchedulesStore } from '@/stores/schedules'

type Wrapper = ReturnType<typeof mountPage>
const mountPage = () => mount(ScheduleSetting, { attachTo: document.body })
const button = (wrapper: Wrapper, text: string) => wrapper.findAll('button').find((item) => item.text() === text)!
const daily = buildRule({ repeat: 'daily', time: '09:00' })

describe('设置中的定时任务', () => {
  const switchSession = vi.fn<(id: string) => void>()

  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.useFakeTimers({ now: new Date('2026-12-12T08:00'), toFake: ['Date'] })
    switchSession.mockReset()
    chat.store = reactive({ sessions: [{ id: 'session-1' }], switchSession })
  })
  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('新建：选择每周几天，预览下一次的时间，保存后出现在列表中', async () => {
    const wrapper = mountPage()
    expect(wrapper.get('.overview-level').text()).toBe('还没有')
    await button(wrapper, '新建').trigger('click')
    const form = wrapper.get('form')
    expect(button(wrapper, '保存').attributes('disabled')).toBeDefined()
    await form.get('input.title').setValue('整理下载')
    await form.get('textarea').setValue('把下载文件夹按类型整理')
    await form.get('select').setValue('weekly')
    await form.get('input[type="time"]').setValue('18:00')
    await button(wrapper, '周五').trigger('click')
    expect(form.get('.preview').text()).toBe('每周一、周五 18:00，下一次在后天 18:00')
    await form.trigger('submit')

    expect(useSchedulesStore().schedules).toMatchObject([{ title: '整理下载', rule: { type: 'weekly', days: [1, 5], time: '18:00' } }])
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.get('.overview-level').text()).toBe('1 个')
    expect(wrapper.get('.schedule .title').text()).toBe('整理下载')
  })

  it('时间已经过去时留在表单中说明原因', async () => {
    const wrapper = mountPage()
    await button(wrapper, '新建').trigger('click')
    const form = wrapper.get('form')
    await form.get('input.title').setValue('查航班')
    await form.get('textarea').setValue('查一下航班')
    await form.get('select').setValue('once')
    await form.trigger('submit')
    expect(form.get('.error').text()).toContain('没有说明什么时候')
    await form.get('input[type="date"]').setValue('2026-12-11')
    await form.trigger('submit')
    expect(form.get('.error').text()).toContain('已经过去')
    expect(useSchedulesStore().schedules).toEqual([])
  })

  it('编辑、停用、立即运行、查看结果、删除', async () => {
    const store = useSchedulesStore()
    const onDue = vi.fn<() => void>()
    store.onDue(onDue)
    const { id } = store.create({ title: '整理新闻', prompt: '整理', rule: daily })
    store.recordRun(id, { at: Date.now() - 60_000, status: 'failed', error: '没有配置搜索服务' })
    store.setSession(id, 'session-1')
    const wrapper = mountPage()
    expect(wrapper.get('.last-run').text()).toBe('今天 07:59 没有做成：没有配置搜索服务')

    await button(wrapper, '编辑').trigger('click')
    expect((wrapper.get('form input[type="time"]').element as HTMLInputElement).value).toBe('09:00')
    await wrapper.get('form textarea').setValue('整理五条')
    await wrapper.get('form').trigger('submit')
    expect(store.find(id)!.prompt).toBe('整理五条')

    await wrapper.get('.switch input').setValue(false)
    expect(store.find(id)).toMatchObject({ enabled: false, nextAt: null })

    await button(wrapper, '立即运行').trigger('click')
    expect(onDue).toHaveBeenCalledTimes(1)
    store.recordRun(id, { at: Date.now(), status: 'running' })
    await nextTick()
    expect(button(wrapper, '立即运行').attributes('disabled')).toBeDefined()

    await button(wrapper, '查看结果').trigger('click')
    expect(switchSession).toHaveBeenCalledWith('session-1')
    expect(useSceneStore().interactiveAreaState.visible).toBe(true)

    await button(wrapper, '删除').trigger('click')
    expect(store.schedules).toHaveLength(1)
    await button(wrapper, '确认删除？').trigger('click')
    expect(store.schedules).toEqual([])
  })

  it('只做一次的做完后不能直接启用，要先改时间；技能总开关关着时提示', async () => {
    localStorage.setItem('schedules/items', JSON.stringify([{
      id: 's', title: '查航班', prompt: '查', rule: { type: 'once', at: Date.now() - 1000 }, enabled: false, nextAt: null, createdAt: 0, updatedAt: 0,
    }]))
    useAgentStore().enabled = false
    const wrapper = mountPage()
    expect(wrapper.get('.setting-desc.warn').text()).toContain('总开关')
    const input = wrapper.get('.switch input')
    await input.setValue(true)
    expect(wrapper.get('.error').text()).toContain('请先改时间')
    expect((input.element as HTMLInputElement).checked).toBe(false)
  })
})
