import type { EmotionState, EmotionValues } from '@/character/modules/emotion'
import type { CharacterProfile, CharacterTurn } from '@/character/types'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it } from 'vitest'
import {
  advanceCharacterState,
  createCharacterState,
  deriveCharacterParts,
  resetCharacterState,
  restoreCharacterState,
  updateCharacterState,
} from '@/character/engine'
import {
  applyEmotionAppraisal,
  buildEmotionContext,
  calmEmotion,
  DEFAULT_EMOTION_BASELINE,
  describeEmotion,
  EMOTION_BASELINE_SYSTEM_PROMPT,
  EMOTION_GUIDE,
  emotionModule,
  parseEmotionBaseline,
  relaxEmotion,
} from '@/character/modules/emotion'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = new Date(2026, 11, 6, 23, 40).getTime()

const profile: CharacterProfile = { id: 'atri', name: 'ATRI', personality: '活泼、好奇心强', background: '', speakingStyle: '' }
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
    request: '你唱歌真好听！',
    reply: '嘿嘿，那当然！',
    rawReply: '[happy] 嘿嘿，那当然！',
    emotionTags: ['happy'],
    history: [],
    skills: [],
    interrupted: false,
    ...patch,
  }
}

function stirred(current: Partial<EmotionValues>, cause = ''): EmotionState {
  const state = calmEmotion(DEFAULT_EMOTION_BASELINE)
  return { ...state, current: { ...state.current, ...current }, cause, causeAt: cause ? NOW : 0 }
}

describe('整理成说明', () => {
  it('六个维度各用一个说法；明显偏离平时的注明，并说明是什么事让情绪起伏', () => {
    expect(describeEmotion(calmEmotion(DEFAULT_EMOTION_BASELINE))).toBe('你现在心情不错，精神平常，有一点好奇，挺信任用户，不怎么累，心平气和。')

    expect(describeEmotion(stirred({ pleasure: 85, energy: 70, fatigue: 5, irritation: 15 }, '用户夸你唱歌好听'))).toBe([
      '你现在非常开心（比平时更开心），比较活跃（比平时更兴奋），有一点好奇，挺信任用户，精力充沛（比平时更有精神），心平气和。',
      '让你情绪起伏的事：用户夸你唱歌好听',
    ].join('\n'))

    // 偏离得不明显时不注明，也不再提起因
    expect(describeEmotion(stirred({ pleasure: 65 }, '用户夸你唱歌好听'))).toBe('你现在心情不错，精神平常，有一点好奇，挺信任用户，不怎么累，心平气和。')
  })
})

describe('随时间平复', () => {
  it('偏离基准的部分按各维度的半衰期减小，回到基准后忘掉起因', () => {
    const state = stirred({ pleasure: 80, energy: 70, trust: 20 }, '用户夸你唱歌好听')

    const hourLater = relaxEmotion(state, HOUR)
    expect(hourLater.current.pleasure).toBeCloseTo(70)
    expect(hourLater.current.energy).toBeCloseTo(55)
    expect(hourLater.current.trust).toBeCloseTo(60 - 40 * 0.5 ** (1 / 6))
    expect(hourLater.cause).toBe('用户夸你唱歌好听')

    // 分几次推进与一次推进的结果一样
    const stepwise = relaxEmotion(relaxEmotion(state, 20 * MINUTE), 40 * MINUTE)
    expect(stepwise.current.pleasure).toBeCloseTo(hourLater.current.pleasure)

    const dayLater = relaxEmotion(state, 3 * 24 * HOUR)
    expect(dayLater).toEqual(calmEmotion(DEFAULT_EMOTION_BASELINE))
  })

  it('已经在基准、或者时间没有往前走时不变', () => {
    const calm = calmEmotion(DEFAULT_EMOTION_BASELINE)
    expect(relaxEmotion(calm, HOUR)).toBe(calm)
    const state = stirred({ pleasure: 80 })
    expect(relaxEmotion(state, 0)).toBe(state)
  })

  it('读取角色状态时按经过的时间推进', () => {
    const saved = createCharacterState([emotionModule], profile, NOW)
    saved.parts.emotion!.data = stirred({ irritation: 50 }, '用户催了你三次')
    const later = advanceCharacterState(saved, [emotionModule], profile, NOW + 45 * MINUTE)
    expect((later.parts.emotion!.data as EmotionState).current.irritation).toBeCloseTo(30)
  })
})

describe('随对话更新', () => {
  it('交给模型的内容：固定的要求（各维度的含义、输出格式）；每轮的依据（平时和现在的情绪、起因、时间、这一轮的情绪标签）', () => {
    expect(EMOTION_GUIDE).toContain('- pleasure（愉悦度）：开心还是低落，50 为不悲不喜')
    expect(EMOTION_GUIDE).toContain('"pleasure": 变化量, "energy": 变化量, "curiosity": 变化量, "trust": 变化量, "fatigue": 变化量, "irritation": 变化量, "reason": "原因"')

    const context = buildEmotionContext(stirred({ pleasure: 80.4 }, '用户夸你唱歌好听'), turn(), ctx)
    expect(context).toContain('角色平时的情绪（基准，过一段时间会慢慢回到这里）：愉悦度 60，活跃度 50，好奇心 50，信任感 60，疲倦度 20，烦躁度 10')
    expect(context).toContain('角色现在的情绪：愉悦度 80，活跃度 50，')
    expect(context).toContain('之前让角色情绪起伏的事：用户夸你唱歌好听')
    expect(context).toContain('现在的时间：2026-12-06 23:40:00 星期日')
    expect(context).toContain('角色这一轮回复里用到的情绪标签：happy')
    expect(context).not.toContain('变化量')

    const plain = buildEmotionContext(calmEmotion(DEFAULT_EMOTION_BASELINE), turn({ emotionTags: [] }), ctx)
    expect(plain).not.toContain('之前让角色情绪起伏的事')
    expect(plain).not.toContain('情绪标签')
  })

  it('按模型给出的变化量更新：限制每轮的变化与取值范围，不合法的维度不变，记下原因', () => {
    const state = stirred({ pleasure: 90, irritation: 5 })
    const next = applyEmotionAppraisal(state, {
      pleasure: 8,
      energy: '6',
      curiosity: 40,
      trust: 'a lot',
      fatigue: 2.6,
      irritation: -9,
      reason: '  用户夸你\n唱歌好听 ',
    }, turn(), { ...ctx, now: NOW + MINUTE })
    expect(next.current).toEqual({ pleasure: 98, energy: 56, curiosity: 75, trust: 60, fatigue: 23, irritation: 0 })
    expect(next).toMatchObject({ baseline: DEFAULT_EMOTION_BASELINE, cause: '用户夸你 唱歌好听', causeAt: NOW + MINUTE })
  })

  it('没有任何变化、或者输出不合法时保持原样（起因也不变）', () => {
    const state = stirred({ pleasure: 80 }, '用户夸你唱歌好听')
    expect(applyEmotionAppraisal(state, { pleasure: 0, energy: 0, reason: '没什么' }, turn(), ctx)).toBe(state)
    expect(applyEmotionAppraisal(state, undefined, turn(), ctx)).toBe(state)
    expect(applyEmotionAppraisal(state, '开心', turn(), ctx)).toBe(state)
    // 有变化但没说原因：保留之前的起因
    expect(applyEmotionAppraisal(state, { pleasure: -3 }, turn(), ctx)).toMatchObject({ cause: '用户夸你唱歌好听', current: { pleasure: 77 } })
  })

  it('每轮回复后由模型判断，与其他项合在一次请求里', async () => {
    const model = textModel('{"emotion": {"pleasure": 10, "curiosity": 5, "reason": "用户夸你唱歌好听"}}')
    const saved = createCharacterState([emotionModule], profile, NOW)
    const { state, appraised, errors } = await updateCharacterState({ modules: [emotionModule], turn: turn(), profile, load: () => saved, model, now: () => NOW })
    expect(errors).toEqual([])
    expect(appraised).toEqual(['emotion'])
    expect(state.parts.emotion?.data).toMatchObject({ current: { pleasure: 70, curiosity: 55 }, cause: '用户夸你唱歌好听' })
    expect(JSON.stringify(model.doGenerateCalls[0]!.prompt[0])).toContain('## 情绪（emotion）')
  })
})

describe('由人设判断基准', () => {
  it('解析模型的判断：取整、限制在 0~100，缺少的维度用普通的值；一个维度都没有时抛出', () => {
    expect(parseEmotionBaseline('好的：{"pleasure": 75.6, "energy": "80", "curiosity": 120, "trust": -5, "fatigue": null}')).toEqual({
      pleasure: 76,
      energy: 80,
      curiosity: 100,
      trust: 0,
      fatigue: 20,
      irritation: 10,
    })
    expect(() => parseEmotionBaseline('她平时很开心')).toThrow('无法解析情绪基准的判断结果')
    expect(() => parseEmotionBaseline('{"mood": 80}')).toThrow('无法解析情绪基准的判断结果')
  })

  it('请求一次模型得出基准；换基准时此刻的情绪跟着平移，保留偏离平时的部分', async () => {
    const model = textModel('{"pleasure": 75, "energy": 80, "curiosity": 85, "trust": 70, "fatigue": 15, "irritation": 10}')
    const saved = createCharacterState([emotionModule], profile, NOW)
    // 还没判断出基准时已经聊过：比平时开心 10
    saved.parts.emotion!.data = stirred({ pleasure: 70 }, '用户夸你唱歌好听')

    const result = await deriveCharacterParts({ targets: [emotionModule], profile, model, load: () => saved, now: () => NOW })
    expect(result.derived).toEqual(['emotion'])
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(model.doGenerateCalls[0]!.prompt[0]).toEqual({ role: 'system', content: EMOTION_BASELINE_SYSTEM_PROMPT })
    expect(JSON.stringify(model.doGenerateCalls[0]!.prompt[1])).toContain('活泼、好奇心强')
    expect(result.state.parts.emotion?.data).toEqual({
      baseline: { pleasure: 75, energy: 80, curiosity: 85, trust: 70, fatigue: 15, irritation: 10 },
      current: { pleasure: 85, energy: 80, curiosity: 85, trust: 70, fatigue: 15, irritation: 10 },
      cause: '用户夸你唱歌好听',
      causeAt: NOW,
    })
  })

  it('版本 1 是还没实现时的占位：读到它保存的空数据时重新初始化', () => {
    const restored = restoreCharacterState({ parts: { emotion: { version: 1, data: {} } } }, [emotionModule], profile, NOW)
    expect(restored.parts.emotion).toEqual({ version: emotionModule.version, data: calmEmotion(DEFAULT_EMOTION_BASELINE) })
  })

  it('人设什么都没写时不请求模型，用普通的基准', async () => {
    const model = textModel('{}')
    const blank = { ...profile, personality: '' }
    const saved = createCharacterState([emotionModule], blank, NOW)
    const result = await deriveCharacterParts({ targets: [emotionModule], profile: blank, model, load: () => saved })
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(result.state.parts.emotion?.data).toEqual(calmEmotion(DEFAULT_EMOTION_BASELINE))
  })

  it('恢复成初始的样子：回到基准，基准保留，不用重新判断', () => {
    const baseline = { ...DEFAULT_EMOTION_BASELINE, pleasure: 75 }
    const saved = createCharacterState([emotionModule], profile, NOW)
    saved.parts.emotion = { version: emotionModule.version, data: { ...calmEmotion(baseline), current: { ...baseline, irritation: 60 }, cause: '用户催了你三次', causeAt: NOW }, source: 'persona' }
    const reset = resetCharacterState(saved, [emotionModule], profile, NOW)
    expect(reset.parts.emotion).toEqual({ version: emotionModule.version, data: calmEmotion(baseline), source: 'persona' })
  })
})
