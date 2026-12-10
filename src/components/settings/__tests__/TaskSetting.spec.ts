import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import TaskSetting from '@/components/settings/TaskSetting.vue'
import { useTasksStore } from '@/stores/tasks'

function mountTasks() {
  return mount(TaskSetting, { attachTo: document.body })
}

function titles(wrapper: ReturnType<typeof mountTasks>) {
  return wrapper.findAll('.task .title').map((item) => item.text())
}

describe('设置中的待办', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    // jsdom 没有实现滚动（开始编辑时会滚动到编辑表单）
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('没有待办时显示都完成了；从添加栏添加后出现在列表中，添加栏清空', async () => {
    const wrapper = mountTasks()
    expect(wrapper.get('.overview-level').text()).toBe('都完成了')
    expect(wrapper.get('.empty').text()).toContain('没有待办')
    expect(wrapper.get('.add').attributes('disabled')).toBeDefined()

    await wrapper.get('.quick-add .field.title').setValue('写周报')
    await wrapper.get('.quick-add').trigger('submit')

    expect(useTasksStore().pending.map((task) => task.title)).toEqual(['写周报'])
    expect(titles(wrapper)).toEqual(['写周报'])
    expect(wrapper.get('.overview-level').text()).toBe('1 项未完成')
    expect((wrapper.get('.quick-add .field.title').element as HTMLInputElement).value).toBe('')
  })

  it('有逾期的待办时概览变红，按筛选查看', async () => {
    const tasks = useTasksStore()
    tasks.createTask({ title: '交作业', due: Date.now() - 60_000, dueHasTime: true })
    tasks.createTask({ title: '读书' })
    const wrapper = mountTasks()

    expect(wrapper.get('.overview').classes()).toContain('high')
    expect(wrapper.get('.stat b.overdue').text()).toBe('1')
    expect(titles(wrapper)).toHaveLength(2)

    const overdue = wrapper.findAll('.view').find((chip) => chip.text().startsWith('逾期'))!
    expect(overdue.get('.count').text()).toBe('1')
    await overdue.trigger('click')
    expect(titles(wrapper)).toEqual(['交作业'])
    expect(wrapper.get('.task .meta').text()).toContain('已逾期')
  })

  it('勾选完成后移到「已完成」，可以清除已完成的', async () => {
    const tasks = useTasksStore()
    tasks.createTask({ title: '买牛奶' })
    const wrapper = mountTasks()

    await wrapper.get('.task .check').trigger('change')
    expect(tasks.pending).toHaveLength(0)
    expect(titles(wrapper)).toEqual([])

    await wrapper.findAll('.view').find((chip) => chip.text() === '已完成')!.trigger('click')
    expect(titles(wrapper)).toEqual(['买牛奶'])
    await wrapper.get('.footer .small').trigger('click')
    expect(tasks.tasks).toHaveLength(0)
  })

  it('编辑任务：改了内容后保存', async () => {
    const tasks = useTasksStore()
    tasks.createTask({ title: '开会' })
    const wrapper = mountTasks()

    await wrapper.get('.task .body').trigger('dblclick')
    await nextTick()
    const form = wrapper.get('.edit')
    await form.get('input.field').setValue('开周会')
    await form.get('textarea').setValue('带上周报')
    await form.trigger('submit')

    expect(tasks.pending[0]).toMatchObject({ title: '开周会', notes: '带上周报' })
    expect(wrapper.find('.edit').exists()).toBe(false)
    expect(titles(wrapper)).toEqual(['开周会'])
  })
})
