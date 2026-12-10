import type { RelationshipState, Rhythm } from '@/character/modules/relationship/state'
import type { CharacterProfile, CharacterScene, CharacterTurn } from '@/character/types'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it } from 'vitest'
import {
  advanceCharacterState,
  createCharacterState,
  deriveCharacterParts,
  resetCharacterState,
  updateCharacterState,
} from '@/character/engine'
import { emotionModule } from '@/character/modules/emotion'
import { relationshipModule } from '@/character/modules/relationship'
import { applyRelationshipAppraisal, buildRelationshipContext, RELATIONSHIP_GUIDE } from '@/character/modules/relationship/appraisal'
import { describeRelationship, usualHours } from '@/character/modules/relationship/describe'
import { parseRelationshipOrigin, RELATIONSHIP_ORIGIN_SYSTEM_PROMPT } from '@/character/modules/relationship/origin'
import {
  affectionWordOf,
  createRelationship,
  DAY,
  familiarityOf,
  observeRhythm,
  relaxAffection,
  stageOf,
} from '@/character/modules/relationship/state'

/** 2026-12-06（星期日）的某个时刻，day 为相对的天数 */
function at(day: number, hour = 21, minute = 5): number {
  return new Date(2026, 11, 6 + day, hour, minute).getTime()
}

const NOW = at(0)

const profile: CharacterProfile = { id: 'atri', name: 'ATRI', personality: '活泼、温柔', background: '', speakingStyle: '' }

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

function textModel(text: string) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({ content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
  })
}

function turn(patch: Partial<CharacterTurn> = {}): CharacterTurn {
  return {
    scene: 'chat',
    at: NOW,
    request: '今天加班到好晚',
    reply: '辛苦啦，早点休息哦',
    rawReply: '辛苦啦，早点休息哦',
    emotionTags: [],
    history: [],
    skills: [],
    interrupted: false,
    ...patch,
  }
}

function relationship(patch: Partial<RelationshipState> = {}, rhythm: Partial<Rhythm> = {}): RelationshipState {
  const state = createRelationship()
  return { ...state, ...patch, rhythm: { ...state.rhythm, ...rhythm } }
}

function describeIn(state: RelationshipState, scene: CharacterScene = 'chat', now = NOW): string {
  return describeRelationship(state, { scene, now, profile })
}

const ctx = { now: NOW, profile }

describe('熟悉度与好感度', () => {
  it('熟悉度由一起聊天的日子、聊的轮数、交心的程度算出，越往后增长越慢；人设中的关系是起点', () => {
    const fresh = createRelationship()
    expect(familiarityOf(fresh)).toBe(0)
    expect(stageOf(familiarityOf(fresh))).toBe('还很陌生')

    // 每天聊十几轮：一周左右渐渐熟悉，一个月左右很亲近
    const week = relationship({ openness: 6 }, { days: 7, chats: 105 })
    const month = relationship({ openness: 25 }, { days: 30, chats: 450 })
    expect(stageOf(familiarityOf(week))).toBe('渐渐熟悉起来了')
    expect(stageOf(familiarityOf(month))).toBe('很亲近')
    expect(familiarityOf(month)).toBeLessThan(100)

    const childhood = relationship({ origin: { role: '你是用户的青梅竹马', familiarity: 88, affection: 70 } })
    expect(familiarityOf(childhood)).toBeCloseTo(88)
    expect(familiarityOf({ ...childhood, rhythm: week.rhythm })).toBeGreaterThan(88)
  })

  it('好感度的说法', () => {
    expect(affectionWordOf(10)).toBe('你对用户很不满')
    expect(affectionWordOf(50)).toBe('你对用户挺有好感')
    expect(affectionWordOf(95)).toBe('你非常喜欢用户，很在乎 TA')
  })

  it('闹别扭以后随时间慢慢消气；高于起点时不会随时间降低', () => {
    const upset = relationship({ affection: 30 })
    expect(relaxAffection(upset, 7 * DAY).affection).toBeCloseTo(40)
    expect(relaxAffection(upset, 100 * DAY).affection).toBe(50)
    expect(relaxAffection(upset, 0)).toBe(upset)
    const fond = relationship({ affection: 80 })
    expect(relaxAffection(fond, 100 * DAY)).toBe(fond)

    // 读取角色状态时按经过的时间推进
    const saved = createCharacterState([relationshipModule], profile, NOW)
    saved.parts.relationship!.data = upset
    const later = advanceCharacterState(saved, [relationshipModule], profile, NOW + 7 * DAY)
    expect((later.parts.relationship!.data as RelationshipState).affection).toBeCloseTo(40)
  })
})

describe('相处的节奏（不需要模型）', () => {
  it('记下认识的时间、聊了几轮几天、连续聊了几天、常来的时间、常找角色帮什么忙', () => {
    let rhythm = createRelationship().rhythm
    rhythm = observeRhythm(rhythm, turn({ at: at(-2, 21, 5) }))
    rhythm = observeRhythm(rhythm, turn({ at: at(-2, 21, 40) }))
    rhythm = observeRhythm(rhythm, turn({ at: at(-2, 22, 10), scene: 'task', skills: ['天气', '天气'] }))
    expect(rhythm).toMatchObject({ metAt: at(-2, 21, 5), lastChatAt: at(-2, 22, 10), chats: 3, days: 1, streak: 1, lastDate: '2026-12-04' })
    // 同一个小时只算一次，之前的慢慢变淡
    expect(rhythm.hours[21]).toBeCloseTo(0.97)
    expect(rhythm.hours[22]).toBe(1)
    expect(rhythm.helps).toEqual({ 天气: 1 })

    // 主动交互不算用户来找角色
    rhythm = observeRhythm(rhythm, turn({ at: at(-1, 12), scene: 'proactive' }))
    expect(rhythm.chats).toBe(3)

    rhythm = observeRhythm(rhythm, turn({ at: at(-1, 9) }))
    expect(rhythm).toMatchObject({ days: 2, streak: 2, bestStreak: 2 })
    // 隔了一天没聊，连续的天数重新算
    rhythm = observeRhythm(rhythm, turn({ at: at(1, 9) }))
    expect(rhythm).toMatchObject({ days: 3, streak: 1, bestStreak: 2, metAt: at(-2, 21, 5) })
  })

  it('记下角色说话时被打断的情况（越早的越淡）', () => {
    let rhythm = createRelationship().rhythm
    rhythm = observeRhythm(rhythm, turn({ interrupted: true }))
    rhythm = observeRhythm(rhythm, turn({ scene: 'proactive', interrupted: true }))
    rhythm = observeRhythm(rhythm, turn())
    expect(rhythm.replies).toBeCloseTo(1 + 0.9 + 0.81)
    expect(rhythm.interrupted).toBeCloseTo(0.9 + 0.81)
  })

  it('用户常来的时间段：连在一起的小时合成一段，跨过午夜的也算一段，最多两段', () => {
    const hours = Array.from({ length: 24 }, () => 0)
    Object.assign(hours, { 12: 3, 21: 5, 22: 6, 23: 4, 8: 0.5 })
    expect(usualHours(hours)).toEqual([[21, 22, 23], [12]])

    const night = Array.from({ length: 24 }, () => 0)
    Object.assign(night, { 23: 5, 0: 6, 1: 4, 15: 3.5 })
    expect(usualHours(night)).toEqual([[23, 0, 1], [15]])
  })
})

describe('整理成说明', () => {
  it('还没聊过天时：只说关系本身；人设中本来就熟悉时不说「认识」', () => {
    expect(describeIn(createRelationship())).toBe('你们还没有在这里聊过天。你们还很陌生，你对用户挺有好感。')

    const childhood = relationship({ origin: { role: '你是用户从小一起长大的青梅竹马。', familiarity: 88, affection: 75 }, affection: 75 })
    expect(describeIn(childhood)).toBe('你是用户从小一起长大的青梅竹马。你们还没有在这里聊过天。你们无话不谈，你很喜欢和用户待在一起。')
    const today = relationship({ origin: childhood.origin }, { metAt: at(0, 20), chats: 3, days: 1, lastChatAt: at(0, 20), lastDate: '2026-12-06' })
    expect(describeIn(today)).toContain('你们今天第一次在这里聊天，已经聊了 3 轮。')
    expect(describeIn({ ...today, origin: createRelationship().origin })).toContain('你们今天刚认识，已经聊了 3 轮。')
  })

  // 相处了一个月的样子
  const mature = relationship({
    affection: 74,
    openness: 12,
    topics: [
      { name: '编程', weight: 5, at: at(-2) },
      { name: '猫', weight: 3, at: at(-40) },
      { name: '考研', weight: 2, at: NOW },
    ],
    rapport: [
      { id: 'r1', text: '用户喜欢你吐槽 TA', at: at(-10) },
      { id: 'r2', text: '用户心情不好时想要你安静地陪着', at: at(-5) },
    ],
    moments: [
      { id: 'm1', tone: 'warm', text: '用户加班到深夜时，你陪着聊到了凌晨', at: at(-12) },
      { id: 'm2', tone: 'funny', text: '你把用户的猫认成了狗，被笑了好久', at: at(-3) },
      { id: 'm3', tone: 'tense', text: '你嫌用户回消息太慢，闹了别扭', at: at(-40) },
      { id: 'm4', tone: 'sad', text: '用户说起了去世的外婆', at: at(-1) },
    ],
    names: { user: '阿明', me: '小亚' },
    impression: '一个嘴上说不累、其实总在硬撑的人',
    nextId: 5,
  }, {
    metAt: at(-31, 20),
    lastChatAt: at(0, 20),
    chats: 640,
    days: 21,
    lastDate: '2026-12-06',
    streak: 5,
    bestStreak: 9,
    hours: Object.assign(Array.from({ length: 24 }, () => 0), { 12: 3, 21: 5, 22: 6, 23: 4, 8: 0.5 }),
    helps: { 网页搜索: 5, 天气: 3.2, 翻译: 1 },
    replies: 8,
    interrupted: 3,
  })

  it('聊天时说得最全：关系、称呼、印象、相处的心得、常聊的话题、作息、常帮的忙、打断、回忆', () => {
    expect(describeIn(mature)).toBe([
      '你们认识 31 天了，其中 21 天聊过天，一共聊了 640 轮。你们很亲近，你很喜欢和用户待在一起。用户跟你说过一些心里话。',
      '你们已经连续 5 天每天都聊天了。',
      '称呼用户「阿明」（用户希望这样叫）；用户叫你「小亚」。',
      '你对用户的印象：一个嘴上说不累、其实总在硬撑的人。',
      '和用户相处的心得：',
      '- 用户喜欢你吐槽 TA',
      '- 用户心情不好时想要你安静地陪着',
      // 猫已经很久没聊了，不算常聊
      '用户常和你聊：编程、考研。',
      '用户平时常在 21 点到 24 点、12 点到 13 点找你。',
      '用户常找你帮忙：网页搜索、天气。',
      '用户最近常常打断你说话，说话尽量简短些。',
      // 闹别扭的事已经淡了；聊天时只提两件
      '你们之间的回忆：',
      '- （昨天，难过）用户说起了去世的外婆',
      '- （3 天前，好笑）你把用户的猫认成了狗，被笑了好久',
    ].join('\n'))
  })

  it('按场景挑选：主动搭话时侧重节奏和话题，办事、提醒时只要关系和相处之道', () => {
    const proactive = describeIn(mature, 'proactive', at(0, 22, 30))
    expect(proactive).toContain('这是用户平时常来找你的时间。')
    expect(proactive).toContain('- （12 天前，温馨）用户加班到深夜时，你陪着聊到了凌晨')
    expect(proactive).not.toContain('常找你帮忙')

    const task = describeIn(mature, 'task')
    expect(task).toContain('用户常找你帮忙：网页搜索、天气。')
    expect(task).toContain('和用户相处的心得：')
    expect(task).not.toContain('常和你聊')
    expect(task).not.toContain('回忆')
    expect(task).not.toContain('连续')

    expect(describeIn(mature, 'event')).toBe([
      '你们认识 31 天了，其中 21 天聊过天，一共聊了 640 轮。你们很亲近，你很喜欢和用户待在一起。用户跟你说过一些心里话。',
      '称呼用户「阿明」（用户希望这样叫）；用户叫你「小亚」。',
      '和用户相处的心得：',
      '- 用户喜欢你吐槽 TA',
      '- 用户心情不好时想要你安静地陪着',
      '用户最近常常打断你说话，说话尽量简短些。',
    ].join('\n'))
  })

  it('不是用户平时会来的时间：聊天时说明用户很少这时来，主动搭话时提醒用户可能不在', () => {
    expect(describeIn(mature, 'chat', at(0, 3, 12))).toContain('用户平时很少在这个时间来找你。')
    expect(describeIn(mature, 'proactive', at(0, 3, 12))).toContain('用户平时很少在这个时间出现。')
    // 次数还少时看不出规律
    const newcomer = relationship({}, { ...mature.rhythm, hours: Object.assign(Array.from({ length: 24 }, () => 0), { 21: 3 }) })
    expect(describeIn(newcomer, 'chat', at(0, 3, 12))).not.toContain('平时')
  })

  it('特别的时候：纪念日、第几轮、隔了几天、今天第一次聊、连续聊天的纪录', () => {
    const met = (day: number) => relationship({}, { metAt: at(day, 10), chats: 99, days: 40, lastChatAt: at(0, 9), lastDate: '2026-12-06' })
    expect(describeIn(met(-99))).toContain('今天是你们认识的第 100 天！这是你们聊的第 100 轮。')
    expect(describeIn(met(-6))).toContain('今天是你们认识的第 7 天！')
    expect(describeIn(met(-8))).not.toContain('今天是')
    const anniversary = relationship({}, { metAt: new Date(2025, 11, 6, 10).getTime(), chats: 3000, days: 200 })
    expect(describeIn(anniversary)).toContain('今天是你们认识 1 周年的纪念日！')

    const away = relationship({}, { metAt: at(-20), chats: 50, days: 10, lastChatAt: at(-3, 20), lastDate: '2026-12-03' })
    expect(describeIn(away)).toContain('距离你们上次聊天已经 3 天了。')

    const yesterday = relationship({}, { metAt: at(-20), chats: 50, days: 10, lastChatAt: at(-1, 23), lastDate: '2026-12-05', streak: 8, bestStreak: 8 })
    expect(describeIn(yesterday)).toContain('这是你们今天第一次聊天。你们已经连续 8 天每天都聊天了，是你们最长的纪录。')
    expect(describeIn(yesterday, 'proactive')).toContain('用户已经 22 个小时没有找你说话了。')
    // 断了的连续天数不再提
    expect(describeIn(away)).not.toContain('连续')
  })
})

describe('随对话更新', () => {
  it('只有用户找角色说话的轮次才请模型判断；依据中有现在的关系、已有条目的编号，输出格式在固定的要求中', () => {
    expect(buildRelationshipContext(mature(), turn({ scene: 'proactive' }), ctx)).toBe('')
    expect(buildRelationshipContext(mature(), turn({ scene: 'event' }), ctx)).toBe('')

    const instructions = buildRelationshipContext(mature(), turn(), ctx)
    expect(instructions).toContain('- 设定：人设中没有特别的设定')
    expect(instructions).toMatch(/- 熟悉度 \d+（.+），好感度 74，都是 0~100/)
    expect(instructions).toContain('- 称呼：用户希望被叫做「阿明」')
    expect(instructions).toContain('- 聊过的话题：编程')
    expect(instructions).toContain('  [r1] 用户喜欢你吐槽 TA')
    expect(instructions).toContain('  [m3]（3 天前，闹别扭）你嫌用户回消息太慢，闹了别扭')
    expect(instructions).not.toContain('"affection"')
    expect(RELATIONSHIP_GUIDE).toContain('"affection": 变化量, "openness": 程度, "topics": [], "rapport": [], "moment": null')
  })

  function mature(): RelationshipState {
    return relationship({
      affection: 74,
      topics: [{ name: '编程', weight: 2, at: at(-2) }],
      rapport: [
        { id: 'r1', text: '用户喜欢你吐槽 TA', at: at(-10) },
        { id: 'r2', text: '用户不喜欢被催着睡觉', at: at(-5) },
      ],
      moments: [{ id: 'm3', tone: 'tense', text: '你嫌用户回消息太慢，闹了别扭', at: at(-3) }],
      names: { user: '阿明', me: '' },
      nextId: 4,
    }, { metAt: at(-30), chats: 300, days: 20 })
  }

  it('好感度：越接近两端越难再变；交心的程度累计起来', () => {
    const apply = (state: RelationshipState, output: unknown) => applyRelationshipAppraisal(state, output, turn(), ctx)
    expect(apply(relationship(), { affection: 2 }).affection).toBe(52)
    expect(apply(relationship({ affection: 90 }), { affection: 2 }).affection).toBeCloseTo(90.4)
    expect(apply(relationship({ affection: 20 }), { affection: -5 }).affection).toBe(18)
    // 每轮最多变化 10
    expect(apply(relationship(), { affection: 30 }).affection).toBe(60)

    expect(apply(relationship({ openness: 4 }), { openness: '2' }).openness).toBe(6)
    expect(apply(relationship(), { openness: 9 }).openness).toBe(3)
  })

  it('记下话题、相处的心得、回忆、称呼和印象；先忘掉翻篇的，再记新的', () => {
    const state = mature()
    const next = applyRelationshipAppraisal(state, {
      affection: 3,
      openness: 1,
      topics: ['编程', '猫', '咖啡'],
      rapport: [
        { id: 'r1', text: '用户喜欢你吐槽 TA，但别太过分' },
        { text: '用户喜欢你吐槽 TA，但别太过分' },
        '用户想要简短的回答',
        { text: '第三条' },
        { text: '第四条' },
      ],
      moment: { tone: 'warm', text: '你们和好了，用户给你讲了个冷笑话' },
      forget: ['m3', 'r9'],
      call_user: '「阿明哥」',
      call_me: '',
      impression: '一个嘴硬心软的人',
    }, turn(), ctx)

    expect(next.affection).toBeCloseTo(74 + 3 * 26 / 50)
    expect(next.openness).toBe(1)
    // 每轮最多两个话题；聊过的热度加一
    expect(next.topics.map((topic) => topic.name)).toEqual(['编程', '猫'])
    expect(next.topics[0]).toMatchObject({ at: NOW })
    expect(next.topics[0]!.weight).toBeCloseTo(2 * 0.5 ** (2 / 30) + 1)
    // 修正、再次确认已有的心得；每轮最多新增两条
    expect(next.rapport).toEqual([
      { id: 'r1', text: '用户喜欢你吐槽 TA，但别太过分', at: NOW },
      { id: 'r2', text: '用户不喜欢被催着睡觉', at: at(-5) },
      { id: 'r4', text: '用户想要简短的回答', at: NOW },
      { id: 'r5', text: '第三条', at: NOW },
    ])
    expect(next.moments).toEqual([{ id: 'm6', tone: 'warm', text: '你们和好了，用户给你讲了个冷笑话', at: NOW }])
    expect(next.nextId).toBe(7)
    expect(next.names).toEqual({ user: '阿明哥', me: '' })
    expect(next.impression).toBe('一个嘴硬心软的人')
  })

  it('同一天里聊到同一个话题只算一次：好几天都聊到才算常聊', () => {
    const talk = (state: RelationshipState, now: number) => applyRelationshipAppraisal(state, { topics: ['编程'] }, turn({ at: now }), { now, profile })
    let state = talk(createRelationship(), at(-1, 9))
    state = talk(state, at(-1, 22))
    expect(state.topics).toEqual([{ name: '编程', weight: 1, at: at(-1, 9) }])
    expect(describeIn(state)).not.toContain('常和你聊')

    state = talk(state, at(0, 9))
    expect(state.topics[0]!.weight).toBeCloseTo(1 + 0.5 ** ((at(0, 9) - at(-1, 9)) / (30 * DAY)))
    expect(describeIn(state)).toContain('用户常和你聊：编程。')
  })

  it('条目太多时：去掉最冷门的话题、最久没确认的心得、最淡的回忆', () => {
    const state = relationship({
      topics: Array.from({ length: 16 }, (_, index) => ({ name: `话题${index}`, weight: 1, at: at(-index) })),
      rapport: Array.from({ length: 8 }, (_, index) => ({ id: `r${index}`, text: `心得${index}`, at: at(-index) })),
      moments: Array.from({ length: 10 }, (_, index) => ({ id: `m${index}`, tone: 'funny' as const, text: `回忆${index}`, at: at(-index) })),
      nextId: 20,
    })
    const next = applyRelationshipAppraisal(state, {
      topics: ['新话题'],
      rapport: ['新心得'],
      moment: { tone: 'unknown', text: '新回忆' },
    }, turn(), ctx)
    expect(next.topics).toHaveLength(16)
    expect(next.topics.map((topic) => topic.name)).not.toContain('话题15')
    expect(next.topics.at(-1)!.name).toBe('新话题')
    expect(next.rapport.map((note) => note.text)).toEqual(['心得0', '心得1', '心得2', '心得3', '心得4', '心得5', '心得6', '新心得'])
    expect(next.moments).toHaveLength(10)
    expect(next.moments.map((moment) => moment.text)).not.toContain('回忆9')
    // 不认识的语气当作温馨
    expect(next.moments.at(-1)).toMatchObject({ text: '新回忆', tone: 'warm' })
  })

  it('没有任何变化、或者输出不合法时保持原样', () => {
    const state = mature()
    const nothing = {
      affection: 0,
      openness: 0,
      topics: [],
      rapport: [],
      moment: null,
      forget: [],
      call_user: '',
      call_me: '',
      impression: '',
    }
    expect(applyRelationshipAppraisal(state, nothing, turn(), ctx)).toBe(state)
    expect(applyRelationshipAppraisal(state, '挺好的', turn(), ctx)).toBe(state)
    expect(applyRelationshipAppraisal(state, [], turn(), ctx)).toBe(state)
    expect(applyRelationshipAppraisal(state, undefined, turn(), ctx)).toBe(state)
    // 已有的回忆不重复记，称呼没变也不算变化
    expect(applyRelationshipAppraisal(state, { moment: { tone: 'tense', text: '你嫌用户回消息太慢，闹了别扭' }, call_user: '阿明' }, turn(), ctx)).toBe(state)
  })

  it('每轮回复后与情绪合在一次请求里；主动交互时只判断情绪，但照样记下节奏', async () => {
    const modules = [emotionModule, relationshipModule]
    let saved = createCharacterState(modules, profile, NOW)
    const model = textModel('{"emotion": {"pleasure": 3}, "relationship": {"affection": 2, "openness": 1, "topics": ["加班"]}}')

    const chat = await updateCharacterState({ modules, turn: turn(), profile, load: () => saved, model, now: () => NOW })
    expect(chat.errors).toEqual([])
    expect(chat.appraised).toEqual(['emotion', 'relationship'])
    saved = chat.state
    const data = saved.parts.relationship!.data as RelationshipState
    expect(data).toMatchObject({ affection: 52, openness: 1, topics: [{ name: '加班', weight: 1, at: NOW }] })
    expect(data.rhythm).toMatchObject({ metAt: NOW, chats: 1, days: 1 })
    expect(JSON.stringify(model.doGenerateCalls[0]!.prompt[0])).toContain('## 和用户的关系（relationship）')

    const proactive = await updateCharacterState({ modules, turn: turn({ scene: 'proactive', at: NOW + 1 }), profile, load: () => saved, model, now: () => NOW + 1 })
    expect(proactive.appraised).toEqual(['emotion'])
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt[0])).not.toContain('relationship')
    expect((proactive.state.parts.relationship!.data as RelationshipState).rhythm).toMatchObject({ chats: 1 })
    expect((proactive.state.parts.relationship!.data as RelationshipState).rhythm.replies).toBeCloseTo(1.9)
  })
})

describe('由人设判断起点', () => {
  it('解析模型的判断：限制在 0~100，缺少的项用默认值；熟悉度和好感都没有时抛出', () => {
    expect(parseRelationshipOrigin('{"role": "你是用户从小一起长大的青梅竹马", "familiarity": "88.6", "affection": 120}')).toEqual({
      role: '你是用户从小一起长大的青梅竹马',
      familiarity: 89,
      affection: 100,
    })
    expect(parseRelationshipOrigin('{"familiarity": 5}')).toEqual({ role: '', familiarity: 5, affection: 50 })
    expect(() => parseRelationshipOrigin('{"role": "朋友"}')).toThrow('无法解析关系起点的判断结果')
    expect(() => parseRelationshipOrigin('她是用户的朋友')).toThrow('无法解析关系起点的判断结果')
  })

  it('请求一次模型得出起点；人设改了时只换起点，好感度跟着平移，相处中积累的都保留', async () => {
    const model = textModel('{"role": "你是用户的青梅竹马", "familiarity": 85, "affection": 60}')
    const saved = createCharacterState([relationshipModule], profile, NOW)
    const before = relationship({ affection: 70, impression: '一个嘴硬心软的人' }, { metAt: at(-3), chats: 20, days: 3 })
    saved.parts.relationship!.data = before

    const result = await deriveCharacterParts({ targets: [relationshipModule], profile, model, load: () => saved, now: () => NOW })
    expect(result.derived).toEqual(['relationship'])
    expect(model.doGenerateCalls[0]!.prompt[0]).toEqual({ role: 'system', content: RELATIONSHIP_ORIGIN_SYSTEM_PROMPT })
    expect(JSON.stringify(model.doGenerateCalls[0]!.prompt[1])).toContain('活泼、温柔')
    const data = result.state.parts.relationship!.data as RelationshipState
    expect(data).toEqual({ ...before, origin: { role: '你是用户的青梅竹马', familiarity: 85, affection: 60 }, affection: 80 })
    expect(describeIn(data)).toMatch(/^你是用户的青梅竹马。你们在这里相处 3 天了/)
  })

  it('人设什么都没写时不请求模型；恢复成初始的样子时从起点重新开始', async () => {
    const model = textModel('{}')
    const blank = { ...profile, personality: '' }
    const saved = createCharacterState([relationshipModule], blank, NOW)
    const result = await deriveCharacterParts({ targets: [relationshipModule], profile: blank, model, load: () => saved })
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(result.state.parts.relationship!.data).toEqual(createRelationship())

    const origin = { role: '你是用户的青梅竹马', familiarity: 85, affection: 60 }
    saved.parts.relationship = {
      version: relationshipModule.version,
      data: relationship({ origin, affection: 90, names: { user: '阿明', me: '' } }, { chats: 300 }),
      source: 'persona',
    }
    const reset = resetCharacterState(saved, [relationshipModule], profile, NOW)
    expect(reset.parts.relationship).toEqual({ version: relationshipModule.version, data: createRelationship(origin), source: 'persona' })
  })
})
