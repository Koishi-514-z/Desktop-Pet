import type { EmotionState } from '@/character/modules/emotion'
import type { PreferencesState } from '@/character/modules/preferences'
import type { RelationshipState } from '@/character/modules/relationship/state'
import type { CharacterProfile, CharacterState } from '@/character/types'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CharacterSetting from '@/components/settings/CharacterSetting.vue'
import { createCharacterState } from '@/character/engine'
import { CHARACTER_MODULES } from '@/character/modules'
import { createPreferences } from '@/character/modules/preferences'
import { createRelationship } from '@/character/modules/relationship/state'
import { useCharacterStore } from '@/stores/character'
import { defaultPersonas } from '@/stores/persona'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
// 2026 年 12 月 9 日（星期三）晚上 8 点
const NOW = new Date(2026, 11, 9, 20, 0).getTime()

const persona = defaultPersonas[0]!
const profile: CharacterProfile = { id: persona.id, name: persona.name, personality: persona.personality, background: '', speakingStyle: '' }

function part<S>(state: CharacterState, key: keyof CharacterState['parts']): S {
  return state.parts[key]!.data as S
}

/** 相处了一段时间的角色：心情很好、聊过不少、喜好有了变化 */
function seasoned(): CharacterState {
  const state = createCharacterState(CHARACTER_MODULES, profile, NOW)
  const emotion = part<EmotionState>(state, 'emotion')
  state.parts.emotion!.data = {
    ...emotion,
    current: { ...emotion.current, pleasure: 85 },
    cause: '用户夸你唱歌好听',
    causeAt: NOW - 10 * MINUTE,
  } satisfies EmotionState
  const relationship = createRelationship()
  state.parts.relationship!.data = {
    ...relationship,
    affection: 72,
    openness: 12,
    rhythm: {
      ...relationship.rhythm,
      metAt: NOW - 20 * DAY,
      lastChatAt: NOW - 2 * MINUTE,
      chats: 180,
      days: 15,
      lastDate: '2026-12-09',
      streak: 4,
      bestStreak: 6,
      hours: relationship.rhythm.hours.map((_, hour) => (hour >= 20 && hour <= 22 ? 6 : hour === 9 ? 1 : 0)),
      helps: { 天气: 3.2 },
      replies: 8,
      interrupted: 2,
    },
    topics: [{ name: '编程', weight: 4, at: NOW - DAY }, { name: '猫', weight: 1, at: NOW - DAY }],
    rapport: [{ id: 'r1', text: '用户喜欢你吐槽 TA', at: NOW - 3 * DAY }],
    moments: [{ id: 'm1', tone: 'funny', text: '你把用户的猫认成了拖把', at: NOW - 5 * DAY }],
    names: { user: '阿明', me: '小亚' },
    impression: '嘴硬心软的程序员',
  } satisfies RelationshipState
  state.parts.preferences!.data = {
    ...createPreferences(),
    items: [
      { id: 'p1', subject: '螃蟹', level: 3, origin: 'persona', reason: '', since: 0, seenAt: 0 },
      { id: 'p2', subject: '下雨天', level: -2, origin: 'grown', reason: '你被雨淋过一次', since: NOW - 2 * DAY, seenAt: NOW - 2 * DAY },
    ],
    journal: [{ at: NOW - 30 * MINUTE, user: '推荐你听这首歌', reply: '好呀，我去听听', notable: true }],
    reviewedAt: NOW - DAY,
  } satisfies PreferencesState
  return { ...state, turns: 180, updatedAt: NOW - 5 * MINUTE }
}

describe('角色状态页面', () => {
  let store: ReturnType<typeof useCharacterStore>

  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    // 时间固定；计时器不走（不会在后台由人设推导）
    vi.useFakeTimers({ now: NOW })
    // 在组件外先创建 store：providers store 挂载时会请求本地的语音服务，这里不需要（Vue 给出的提示不关心）
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    store = useCharacterStore()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('按模块的顺序列出各项状态；还没推导的人格显示出来', () => {
    const wrapper = mount(CharacterSetting)
    expect(wrapper.get('.overview-level').text()).toBe('ATRI')
    expect(wrapper.findAll('.tile-title').map((title) => title.text())).toEqual([
      '人格与性格',
      '时间与作息',
      '情绪',
      '和用户的关系',
      '喜好',
      '正在做的事',
      '小目标',
      '交给角色的说明',
    ])
    expect(wrapper.text()).toContain('还没有由人设总结出来')
    expect(wrapper.text()).toContain('还没有由人设推导')
    expect(wrapper.text()).toContain('现在是 2026 年 12 月 9 日（农历冬月初一）星期三 晚上 8:00。')
    expect(wrapper.text()).toContain('还没有实现，暂时没有内容')
  })

  it('由人设推导失败时显示出来：还会自动重试，或者等下次聊天时再试', async () => {
    const failure = vi.spyOn(store, 'derivationFailure').mockImplementation((key) => (key === 'personality' ? { count: 1, retryAt: NOW + 30_000 } : null))
    const wrapper = mount(CharacterSetting)
    expect(wrapper.text()).toContain('由人设推导时出错，会再试')
    expect(wrapper.findAll('.tile-summary')[0]!.text()).toBe('推导失败，稍后自动重试')

    failure.mockImplementation((key) => (key === 'personality' ? { count: 6, retryAt: null } : null))
    store.lastError = '人格与性格（由人设推导）：网络错误'
    await wrapper.vm.$nextTick()
    expect(wrapper.findAll('.tile-summary')[0]!.text()).toBe('推导失败，下次聊天时再试')
    expect(wrapper.text()).toContain('上次更新或推导时出错：人格与性格（由人设推导）：网络错误')
  })

  it('显示相处中形成的情绪、关系和喜好', () => {
    store.states[persona.id] = seasoned()
    const wrapper = mount(CharacterSetting)
    const text = wrapper.text()

    expect(wrapper.get('.overview-stats').text()).toContain('180更新过的轮数')
    expect(wrapper.get('.overview-stats').text()).toContain('5 分钟前上次更新')

    // 情绪：明显偏离平时的维度标出来，附上原因
    expect(text).toContain('非常开心（比平时更开心）')
    expect(text).toContain('用户夸你唱歌好听（10 分钟前）')

    // 关系
    expect(text).toContain('很喜欢和用户待在一起')
    expect(text).toContain('15 天聊过天，一共 180 轮')
    expect(text).toContain('称呼用户「阿明」；用户叫角色「小亚」')
    expect(text).toContain('嘴硬心软的程序员')
    expect(text).toContain('常在 20 点到 23 点来')
    expect(text).toContain('25%')
    expect(text).toContain('用户喜欢你吐槽 TA')
    expect(text).toContain('你把用户的猫认成了拖把')
    // 热度不够的话题淡化显示
    const topics = wrapper.findAll('.chip').filter((chip) => chip.text().startsWith('编程') || chip.text().startsWith('猫'))
    expect(topics.map((chip) => chip.classes('dim'))).toEqual([false, true])

    // 喜好
    expect(text).toContain('非常喜欢螃蟹')
    expect(text).toContain('讨厌下雨天')
    expect(text).toContain('你被雨淋过一次')
    expect(text).toContain('记下 1 轮，其中 1 轮聊到了喜好')
    expect(text).toContain('还没到时候')
  })

  it('交给角色的说明按场景切换', async () => {
    store.states[persona.id] = seasoned()
    const wrapper = mount(CharacterSetting)
    const preview = () => wrapper.get('.preview').text()
    expect(preview()).toContain('# 你此刻的状态')
    expect(preview()).toContain('用户常和你聊：编程。')

    const task = wrapper.findAll('.chip.filter').find((chip) => chip.text() === '帮用户完成任务后回复')!
    await task.trigger('click')
    expect(task.classes('active')).toBe(true)
    expect(preview()).not.toContain('用户常和你聊')
    expect(preview()).toContain('不必特意提起时间')
  })

  it('恢复初始：确认后清空相处中形成的部分', async () => {
    store.states[persona.id] = seasoned()
    const wrapper = mount(CharacterSetting)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)

    const button = wrapper.findAll('.reset-button').find((item) => item.text() === '恢复初始')!
    await button.trigger('click')
    expect(part<RelationshipState>(store.states[persona.id]!, 'relationship').rhythm.chats).toBe(180)

    await button.trigger('click')
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(part<RelationshipState>(store.states[persona.id]!, 'relationship').rhythm.chats).toBe(0)
    expect(wrapper.text()).toContain('还没有在这里聊过天')
  })

  it('展开时显示保存的原始数据', async () => {
    store.states[persona.id] = seasoned()
    const wrapper = mount(CharacterSetting)
    const details = wrapper.get('details.raw-data')
    expect(details.get('pre').text()).toBe('')
    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    expect(details.get('pre').text()).toContain('"impression": "嘴硬心软的程序员"')
  })
})
