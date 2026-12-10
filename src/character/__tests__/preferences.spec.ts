import type { JournalEntry, Preference, PreferencesState } from '@/character/modules/preferences'
import type { CharacterProfile, CharacterScene, CharacterTurn } from '@/character/types'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it } from 'vitest'
import { createCharacterState, deriveCharacterParts, resetCharacterState, updateCharacterState } from '@/character/engine'
import {
  applyPreferenceReview,
  buildPreferenceReview,
  createPreferences,
  describePreferences,
  fadePreferences,
  isReviewDue,
  parsePreferenceSeed,
  PREFERENCE_SEED_SYSTEM_PROMPT,
  PREFERENCES_GUIDE,
  preferencesModule,
  recordTurn,
  reseedPreferences,
} from '@/character/modules/preferences'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** 2026-12-06 的某个时刻，day 为相对的天数 */
function at(day: number, hour = 21, minute = 0): number {
  return new Date(2026, 11, 6 + day, hour, minute).getTime()
}

const NOW = at(0)

const profile: CharacterProfile = { id: 'atri', name: 'ATRI', personality: '活泼，最喜欢吃螃蟹，怕打雷', background: '', speakingStyle: '' }
const ctx = { now: NOW, profile }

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

function item(patch: Partial<Preference> & Pick<Preference, 'id' | 'subject' | 'level'>): Preference {
  return { origin: 'grown', reason: '', since: 0, seenAt: 0, ...patch }
}

function entry(patch: Partial<JournalEntry> = {}): JournalEntry {
  return { at: NOW, user: '在吗', reply: '在呀', notable: false, ...patch }
}

function preferences(patch: Partial<PreferencesState> = {}): PreferencesState {
  return { ...createPreferences(), ...patch }
}

function describeIn(state: PreferencesState, scene: CharacterScene = 'chat', now = NOW): string {
  return describePreferences(state, { scene, now, profile })
}

describe('由人设得出起点', () => {
  it('解析：写明的和推断的分开，程度限制在 -3~3，去掉重复的、程度为 0 的；无法解析时抛出', () => {
    expect(parsePreferenceSeed(JSON.stringify({
      preferences: [
        { subject: '螃蟹', level: 3, explicit: true },
        { subject: '「螃蟹」', level: 2, explicit: true },
        { subject: '热闹', level: '2' },
        { subject: '打雷', level: -5, explicit: true },
        { subject: '无所谓的事', level: 0 },
        { subject: '', level: 1 },
      ],
    }))).toEqual([
      { subject: '螃蟹', level: 3, origin: 'persona' },
      { subject: '热闹', level: 2, origin: 'inferred' },
      { subject: '打雷', level: -3, origin: 'persona' },
    ])
    // 推断的最多 4 条
    const many = { preferences: Array.from({ length: 6 }, (_, index) => ({ subject: `推断${index}`, level: 1, explicit: false })) }
    expect(parsePreferenceSeed(JSON.stringify(many))).toHaveLength(4)
    expect(parsePreferenceSeed('{"preferences": []}')).toEqual([])
    expect(() => parsePreferenceSeed('她喜欢螃蟹')).toThrow('无法解析喜好的整理结果')
    expect(() => parsePreferenceSeed('{"likes": ["螃蟹"]}')).toThrow('无法解析喜好的整理结果')
  })

  it('请求一次模型整理出喜好；人设什么都没写时不请求，也没有喜好', async () => {
    const model = textModel('{"preferences": [{"subject": "螃蟹", "level": 3, "explicit": true}, {"subject": "打雷", "level": -2, "explicit": true}]}')
    const saved = createCharacterState([preferencesModule], profile, NOW)
    const result = await deriveCharacterParts({ targets: [preferencesModule], profile, model, load: () => saved, now: () => NOW })
    expect(model.doGenerateCalls[0]!.prompt[0]).toEqual({ role: 'system', content: PREFERENCE_SEED_SYSTEM_PROMPT })
    expect(JSON.stringify(model.doGenerateCalls[0]!.prompt[1])).toContain('最喜欢吃螃蟹')
    const data = result.state.parts.preferences!.data as PreferencesState
    expect(data.items).toEqual([
      item({ id: 'p1', subject: '螃蟹', level: 3, origin: 'persona' }),
      item({ id: 'p2', subject: '打雷', level: -2, origin: 'persona' }),
    ])
    expect(describeIn(data)).toBe('你非常喜欢螃蟹。\n你讨厌打雷。')

    const blank = { ...profile, personality: '' }
    const empty = textModel('{}')
    const none = await deriveCharacterParts({ targets: [preferencesModule], profile: blank, model: empty, load: () => saved })
    expect(empty.doGenerateCalls).toHaveLength(0)
    expect((none.state.parts.preferences!.data as PreferencesState).items).toEqual([])
  })

  it('人设改了：新旧人设都有的保留相处中的变化，方向反了以人设为准；人设不再提到的，相处中提起过的留下', () => {
    const state = preferences({
      items: [
        item({ id: 'p1', subject: '螃蟹', level: 3, origin: 'persona' }),
        item({ id: 'p2', subject: '热闹', level: 1, origin: 'inferred', reason: '最近觉得有点吵', seenAt: at(-3) }),
        item({ id: 'p3', subject: '打雷', level: -3, origin: 'persona' }),
        item({ id: 'p4', subject: '编程', level: 1, reason: '用户常跟你聊编程', since: at(-9), seenAt: at(-9) }),
        item({ id: 'p5', subject: '晴天', level: 2, origin: 'inferred' }),
        item({ id: 'p6', subject: '下雨天', level: -1, origin: 'inferred', seenAt: at(-2) }),
        item({ id: 'p7', subject: '草莓蛋糕', level: 2, since: at(-5), seenAt: at(-5) }),
      ],
      nextId: 8,
    })
    const seed = [
      { subject: '螃蟹', level: 2, origin: 'persona' as const },
      { subject: '热闹', level: 2, origin: 'persona' as const },
      { subject: '编程', level: 2, origin: 'persona' as const },
      { subject: '打雷', level: 3, origin: 'persona' as const },
    ]
    const next = reseedPreferences(state, seed)
    expect(next.seed).toEqual(seed)
    expect(next.items).toEqual([
      item({ id: 'p1', subject: '螃蟹', level: 3, origin: 'persona' }),
      item({ id: 'p2', subject: '热闹', level: 1, origin: 'persona', reason: '最近觉得有点吵', seenAt: at(-3) }),
      item({ id: 'p4', subject: '编程', level: 1, origin: 'persona', reason: '用户常跟你聊编程', since: at(-9), seenAt: at(-9) }),
      item({ id: 'p8', subject: '打雷', level: 3, origin: 'persona' }),
      // 晴天：人设不再提到，也没在相处中提起过，去掉
      item({ id: 'p6', subject: '下雨天', level: -1, origin: 'grown', seenAt: at(-2) }),
      item({ id: 'p7', subject: '草莓蛋糕', level: 2, since: at(-5), seenAt: at(-5) }),
    ])
    expect(next.nextId).toBe(9)
  })
})

describe('记下对话，适时回顾', () => {
  it('每轮记下摘录，标出聊到喜好的；主动搭话只记角色说的话和时机；提醒不记', () => {
    let state = recordTurn(createPreferences(), turn({ at: at(0, 9) }))
    state = recordTurn(state, turn({ at: at(0, 10), request: '你尝过草莓蛋糕吗', reply: '没有诶，好吃吗？' }))
    state = recordTurn(state, turn({ at: at(0, 12), scene: 'proactive', trigger: '午饭时间', request: '到了午饭时间，提醒用户吃饭', reply: '该吃午饭啦' }))
    expect(state.journal).toEqual([
      { at: at(0, 9), user: '今天加班到好晚', reply: '辛苦啦，早点休息哦', notable: false },
      { at: at(0, 10), user: '你尝过草莓蛋糕吗', reply: '没有诶，好吃吗？', notable: true },
      { at: at(0, 12), user: '', trigger: '午饭时间', reply: '该吃午饭啦', notable: false },
    ])
    expect(recordTurn(state, turn({ scene: 'event' }))).toBe(state)
  })

  it('摘录太多时先去掉最早的、没有聊到喜好的', () => {
    const journal = Array.from({ length: 24 }, (_, index) => entry({ at: at(0, 0, index), notable: index === 0 }))
    const next = recordTurn(preferences({ journal }), turn({ at: at(0, 1) }))
    expect(next.journal).toHaveLength(24)
    expect(next.journal[0]!.notable).toBe(true)
    expect(next.journal.map((item) => item.at)).not.toContain(at(0, 0, 1))
  })

  it('回顾的时机：聊到喜好的对话有两轮、或者聊了很多、或者聊到喜好后过了几天；离上次回顾至少几个小时', () => {
    const notable = (day: number) => entry({ at: at(day), notable: true })
    expect(isReviewDue(createPreferences(), NOW)).toBe(false)
    expect(isReviewDue(preferences({ journal: [notable(0)] }), NOW)).toBe(false)
    expect(isReviewDue(preferences({ journal: [notable(0), notable(0)] }), NOW)).toBe(true)
    expect(isReviewDue(preferences({ journal: [notable(0), notable(0)], reviewedAt: NOW - 2 * HOUR }), NOW)).toBe(false)
    expect(isReviewDue(preferences({ journal: Array.from({ length: 20 }, () => entry()), reviewedAt: NOW - 7 * HOUR }), NOW)).toBe(true)
    expect(isReviewDue(preferences({ journal: Array.from({ length: 19 }, () => entry()), reviewedAt: NOW - 7 * HOUR }), NOW)).toBe(false)
    expect(isReviewDue(preferences({ journal: [notable(-3), entry()], reviewedAt: at(-7) }), NOW)).toBe(true)
    expect(isReviewDue(preferences({ journal: [notable(-1), entry()], reviewedAt: at(-7) }), NOW)).toBe(false)
  })

  it('不到时候不请模型判断；到了时候交给模型现在的喜好和上次回顾以来的摘录（这一轮另外给出）', () => {
    const state = preferences({
      items: [
        item({ id: 'p1', subject: '螃蟹', level: 3, origin: 'persona' }),
        item({ id: 'p2', subject: '热闹', level: 2, origin: 'inferred' }),
        item({ id: 'p3', subject: '编程', level: 1, reason: '用户常跟你聊编程' }),
      ],
      journal: [
        entry({ at: at(-1, 21, 5), user: '你尝过草莓蛋糕吗', reply: '没有诶，好吃吗？', notable: true }),
        entry({ at: at(0, 12), user: '', trigger: '午饭时间', reply: '该吃午饭啦' }),
        entry({ at: NOW, user: '给你带了草莓蛋糕', reply: '哇，好好吃！我最喜欢草莓蛋糕了', notable: true }),
      ],
    })
    expect(buildPreferenceReview(preferences({ journal: [entry({ notable: true })] }), turn(), ctx)).toBe('')

    const review = buildPreferenceReview(state, turn(), ctx)
    expect(review).toContain('[p1] 螃蟹：3（人设中写明）\n[p2] 热闹：2（由人设推断）\n[p3] 编程：1（相处中形成：用户常跟你聊编程）')
    expect(review).toContain('上次回顾以来的对话摘录：\n- 12-05 21:05 用户：你尝过草莓蛋糕吗\n  ATRI：没有诶，好吃吗？\n- 12-06 12:00 （ATRI主动搭话：午饭时间）\n  ATRI：该吃午饭啦')
    expect(review).not.toContain('给你带了草莓蛋糕')
    expect(review).not.toContain('每次最多变化 1 级')
    expect(PREFERENCES_GUIDE).toContain('每次最多变化 1 级')
    expect(PREFERENCES_GUIDE).toContain('3 非常喜欢、2 喜欢')
  })

  it('按回顾更新：每次最多变化一级，变成 0 时去掉，新的喜好记下来；回顾后清空摘录', () => {
    const state = preferences({
      items: [
        item({ id: 'p1', subject: '螃蟹', level: 3, origin: 'persona' }),
        item({ id: 'p2', subject: '打雷', level: -2, origin: 'persona' }),
        item({ id: 'p3', subject: '编程', level: 1, reason: '用户常跟你聊编程', since: at(-10), seenAt: at(-10) }),
        item({ id: 'p4', subject: '热闹', level: 1, origin: 'inferred' }),
      ],
      journal: [entry({ notable: true }), entry({ notable: true })],
      nextId: 5,
    })
    const next = applyPreferenceReview(state, [
      { id: 'p1', level: -3, reason: '最近吃腻了' },
      { id: 'p2', level: 1 },
      { id: 'p3', level: 3, reason: '用户常跟你聊编程，你也越来越感兴趣了' },
      { id: 'p4', level: 0 },
      { subject: '草莓蛋糕', level: 3, reason: '你自己说过最喜欢草莓蛋糕' },
      { subject: '「编程」', level: 2 },
      { subject: '下雨天', level: -1 },
    ], turn(), ctx)
    expect(next.items).toEqual([
      item({ id: 'p1', subject: '螃蟹', level: 2, origin: 'persona', reason: '最近吃腻了', seenAt: NOW }),
      item({ id: 'p2', subject: '打雷', level: -1, origin: 'persona', seenAt: NOW }),
      item({ id: 'p3', subject: '编程', level: 2, reason: '用户常跟你聊编程，你也越来越感兴趣了', since: at(-10), seenAt: NOW }),
      // 角色自己说过的，按它说的程度记
      item({ id: 'p5', subject: '草莓蛋糕', level: 3, reason: '你自己说过最喜欢草莓蛋糕', since: NOW, seenAt: NOW }),
    ])
    // 每次最多处理 6 条：下雨天没有记
    expect(next).toMatchObject({ journal: [], reviewedAt: NOW, nextId: 6 })
  })

  it('人设中写明的喜好最多减弱到「有点」，不会消失或反过来；每次最多新增三条', () => {
    const state = preferences({ items: [item({ id: 'p1', subject: '打雷', level: -1, origin: 'persona' })], nextId: 2 })
    const next = applyPreferenceReview(state, {
      preferences: [
        { id: 'p1', level: 2 },
        { subject: '甲', level: 1 },
        { subject: '乙', level: 1 },
        { subject: '丙', level: -1 },
        { subject: '丁', level: 1 },
      ],
    }, turn(), ctx)
    expect(next.items.map(({ subject, level }) => [subject, level])).toEqual([['打雷', -1], ['甲', 1], ['乙', 1], ['丙', -1]])
  })

  it('模型没有给出合法的回顾时，喜好不变，但也算回顾过了', () => {
    const state = preferences({ items: [item({ id: 'p1', subject: '螃蟹', level: 3 })], journal: [entry({ notable: true })] })
    for (const output of [undefined, '没有变化', { changes: [] }, [null, { id: 'p1' }]]) {
      const next = applyPreferenceReview(state, output, turn(), ctx)
      expect(next.items).toEqual(state.items)
      expect(next).toMatchObject({ journal: [], reviewedAt: NOW })
    }
  })

  it('喜好太多时，先去掉相处中形成的、最淡的', () => {
    const items = [
      item({ id: 'a', subject: '人设里的', level: 1, origin: 'persona' }),
      item({ id: 'b', subject: '淡的', level: 1, seenAt: at(-30) }),
      item({ id: 'c', subject: '近的', level: 1, seenAt: at(-1) }),
      ...Array.from({ length: 21 }, (_, index) => item({ id: `x${index}`, subject: `喜好${index}`, level: 2 })),
    ]
    const next = applyPreferenceReview(preferences({ items, nextId: 100 }), [{ subject: '新的', level: 2 }], turn(), ctx)
    expect(next.items).toHaveLength(24)
    expect(next.items.map((current) => current.subject)).not.toContain('淡的')
    expect(next.items.map((current) => current.subject)).toEqual(expect.arrayContaining(['人设里的', '近的', '新的']))
  })

  it('随时间淡忘：相处中形成的「有点」喜欢或讨厌，两个月没再提起就去掉', () => {
    const state = preferences({
      items: [
        item({ id: 'p1', subject: '一时兴起', level: 1, seenAt: at(-61) }),
        item({ id: 'p2', subject: '真喜欢', level: 2, seenAt: at(-61) }),
        item({ id: 'p3', subject: '推断的', level: 1, origin: 'inferred' }),
        item({ id: 'p4', subject: '最近的', level: -1, seenAt: at(-10) }),
      ],
    })
    expect(fadePreferences(state, NOW).items.map((current) => current.subject)).toEqual(['真喜欢', '推断的', '最近的'])
    expect(fadePreferences(state, at(-30))).toBe(state)
  })

  it('每轮回复后：不到时候不请模型判断，到了时候在那一轮的判断中回顾', async () => {
    let saved = createCharacterState([preferencesModule], profile, NOW)
    const model = textModel('{"preferences": [{"subject": "草莓蛋糕", "level": 3, "reason": "你自己说过最喜欢草莓蛋糕"}]}')
    const update = async (patch: Partial<CharacterTurn>) => {
      const result = await updateCharacterState({ modules: [preferencesModule], turn: turn(patch), profile, load: () => saved, model, now: () => patch.at! })
      saved = result.state
      return result
    }

    const first = await update({ at: at(0, 10), request: '你尝过草莓蛋糕吗', reply: '没有诶，好吃吗？' })
    expect(first.appraised).toEqual([])
    expect(model.doGenerateCalls).toHaveLength(0)

    const second = await update({ at: at(0, 11), request: '给你带了草莓蛋糕', reply: '哇，好好吃！我最喜欢草莓蛋糕了' })
    expect(second.appraised).toEqual(['preferences'])
    expect(JSON.stringify(model.doGenerateCalls[0]!.prompt[0])).toContain('## 喜好（preferences）')
    const data = saved.parts.preferences!.data as PreferencesState
    expect(data.items).toEqual([item({ id: 'p1', subject: '草莓蛋糕', level: 3, reason: '你自己说过最喜欢草莓蛋糕', since: at(0, 11), seenAt: at(0, 11) })])
    expect(data).toMatchObject({ journal: [], reviewedAt: at(0, 11) })

    // 刚回顾过：之后几个小时内不再回顾
    await update({ at: at(0, 12), request: '你喜欢吃什么', reply: '草莓蛋糕！' })
    await update({ at: at(0, 13), request: '那你讨厌什么', reply: '打雷！' })
    expect(model.doGenerateCalls).toHaveLength(1)
  })
})

describe('整理成说明', () => {
  const state = preferences({
    items: [
      item({ id: 'p1', subject: '螃蟹', level: 3, origin: 'persona' }),
      item({ id: 'p2', subject: '热闹', level: 2, origin: 'inferred' }),
      item({ id: 'p3', subject: '打雷', level: -3, origin: 'persona' }),
      item({ id: 'p4', subject: '编程', level: 1, reason: '用户常跟你聊编程，你也渐渐感兴趣了', since: at(-20), seenAt: at(-2) }),
      item({ id: 'p5', subject: '草莓蛋糕', level: 3, reason: '你自己说过最喜欢草莓蛋糕', since: at(-1), seenAt: at(-1) }),
      item({ id: 'p6', subject: '被敷衍', level: -1, reason: '用户有一阵总是嗯嗯啊啊的', since: at(-40), seenAt: at(-40) }),
    ],
  })

  it('按程度分组，最强烈的在前；最近在相处中形成或变化的附上原因', () => {
    expect(describeIn(state)).toBe([
      '你非常喜欢草莓蛋糕（你自己说过最喜欢草莓蛋糕）、螃蟹；喜欢热闹；有点喜欢编程（用户常跟你聊编程，你也渐渐感兴趣了）。',
      '你特别讨厌打雷；有点不喜欢被敷衍。',
    ].join('\n'))
  })

  it('办事、提醒时只写最强烈的几条，不附原因；还没有喜好时为空', () => {
    expect(describeIn(state, 'task')).toBe('你非常喜欢草莓蛋糕、螃蟹；喜欢热闹；有点喜欢编程。\n你特别讨厌打雷；有点不喜欢被敷衍。')
    const many = preferences({ items: Array.from({ length: 6 }, (_, index) => item({ id: `p${index}`, subject: `喜好${index}`, level: index < 2 ? 2 : 1 })) })
    expect(describeIn(many, 'event')).toBe('你喜欢喜好0、喜好1；有点喜欢喜好2、喜好3。')
    expect(describeIn(createPreferences())).toBe('')
  })

  it('恢复成初始的样子：回到人设中的喜好，相处中的变化都不要了', () => {
    const seed = [{ subject: '螃蟹', level: 3, origin: 'persona' as const }, { subject: '打雷', level: -3, origin: 'persona' as const }]
    const saved = createCharacterState([preferencesModule], profile, NOW)
    saved.parts.preferences = { version: preferencesModule.version, data: { ...state, seed, journal: [entry()], reviewedAt: at(-1) }, source: 'persona' }
    const reset = resetCharacterState(saved, [preferencesModule], profile, NOW)
    expect(reset.parts.preferences).toEqual({ version: preferencesModule.version, data: createPreferences(seed), source: 'persona' })
  })
})
