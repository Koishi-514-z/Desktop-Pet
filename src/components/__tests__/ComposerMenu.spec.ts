import type { AttachmentKind } from '@/components/composer-skills'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import { builtinSkills } from '@/agent/skills'
import ComposerMenu from '@/components/ComposerMenu.vue'
import { availableSkillShortcuts, SKILL_SHORTCUTS } from '@/components/composer-skills'

const ALL: Record<AttachmentKind, boolean> = { image: true, screenshot: true, audio: true, document: true }

function mountMenu(props: Partial<InstanceType<typeof ComposerMenu>['$props']> = {}) {
  return mount(ComposerMenu, {
    attachTo: document.body,
    props: { skills: SKILL_SHORTCUTS, selected: null, canAdd: ALL, canScreenshot: true, ...props },
  })
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('输入框旁的「+」菜单', () => {
  it('菜单中的技能都是内置技能；只列出已启用的', () => {
    const ids = new Set(builtinSkills.map((skill) => skill.id))
    expect(SKILL_SHORTCUTS.filter((shortcut) => !ids.has(shortcut.skillId))).toEqual([])
    expect(availableSkillShortcuts(['web', 'research', 'weather']).map((shortcut) => shortcut.label)).toEqual(['网页搜索', '深度研究'])
  })

  it('点击打开，列出附件与技能；选择后发出事件并收起', async () => {
    const wrapper = mountMenu()
    expect(wrapper.find('.menu').exists()).toBe(false)
    await wrapper.get('.menu-toggle').trigger('click')
    expect(wrapper.findAll('.attachment').map((item) => item.text())).toEqual(['图片', '截图', '音频', '文档'])
    expect(wrapper.findAll('.skill-name').map((item) => item.text())).toContain('深度研究')

    await wrapper.findAll('.skill').find((item) => item.text().includes('深度研究'))!.trigger('click')
    expect(wrapper.emitted('select')).toEqual([['research']])
    expect(wrapper.find('.menu').exists()).toBe(false)

    await wrapper.get('.menu-toggle').trigger('click')
    await wrapper.findAll('.attachment')[2]!.trigger('click')
    expect(wrapper.emitted('attach')).toEqual([['audio']])
  })

  it('不能截图时没有截图；达到数量上限的附件不能选；标出已经指定的技能', async () => {
    const wrapper = mountMenu({ canScreenshot: false, canAdd: { ...ALL, image: false }, selected: 'web' })
    await wrapper.get('.menu-toggle').trigger('click')
    expect(wrapper.findAll('.attachment').map((item) => item.text())).toEqual(['图片', '音频', '文档'])
    expect(wrapper.findAll('.attachment')[0]!.attributes('disabled')).toBeDefined()
    expect(wrapper.get('.skill.selected').text()).toContain('网页搜索')
    expect(wrapper.get('.menu-toggle').classes()).toContain('active')
  })

  it('没有可用的技能（关闭了 Agent）时只有附件', async () => {
    const wrapper = mountMenu({ skills: [] })
    await wrapper.get('.menu-toggle').trigger('click')
    expect(wrapper.find('.skills').exists()).toBe(false)
    expect(wrapper.findAll('.attachment')).toHaveLength(4)
  })

  it('点击菜单外面或按 Esc 收起，Esc 不再传给面板', async () => {
    const wrapper = mountMenu()
    await wrapper.get('.menu-toggle').trigger('click')
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await nextTick()
    expect(wrapper.find('.menu').exists()).toBe(false)

    let reachedPanel = false
    document.body.addEventListener('keydown', () => { reachedPanel = true })
    await wrapper.get('.menu-toggle').trigger('click')
    await wrapper.get('.menu').trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('.menu').exists()).toBe(false)
    expect(reachedPanel).toBe(false)
  })

  it('回答桌宠的问题时不能打开', async () => {
    const wrapper = mountMenu({ disabled: true })
    await wrapper.get('.menu-toggle').trigger('click')
    expect(wrapper.find('.menu').exists()).toBe(false)
  })
})
