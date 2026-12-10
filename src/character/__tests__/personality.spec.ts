import type { CharacterProfile } from '@/character/types'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it } from 'vitest'
import { createCharacterState, deriveCharacterParts, describeCharacterState, restoreCharacterState, staleDerivations } from '@/character/engine'
import { buildPersonaPrompt } from '@/character/modules/persona'
import {
  describePersonality,
  parsePersonality,
  PERSONALITY_SYSTEM_PROMPT,
  personalityModule,
} from '@/character/modules/personality'

const NOW = new Date(2026, 11, 6, 15, 0).getTime()

const profile: CharacterProfile = {
  id: 'atri',
  name: 'ATRI',
  personality: '活泼、好奇心强，嘴上逞强',
  background: '被打捞上来的机器人少女',
  speakingStyle: '自称「高性能」',
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

function textModel(text: string) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({ content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
  })
}

const SUMMARY = JSON.stringify({
  traits: ['活泼', '好奇', '嘴硬'],
  core: '你是个充满好奇心的机器人少女，最在意能不能帮上用户。',
  temperament: '你被夸时会很得意，被说不行时会不服气。',
  interaction: '你很亲近用户，喜欢主动搭话。',
  speech: '你常自称「高性能」，句子短而轻快。',
})

describe('人格与性格', () => {
  it('交给模型的人设：名字和写了的各项，没写的不列出', () => {
    expect(buildPersonaPrompt(profile)).toBe([
      '# 人设\n名字：ATRI',
      '性格特点：\n活泼、好奇心强，嘴上逞强',
      '背景故事：\n被打捞上来的机器人少女',
      '说话风格：\n自称「高性能」',
    ].join('\n\n'))
    expect(buildPersonaPrompt({ ...profile, background: '  ', speakingStyle: '' })).toBe('# 人设\n名字：ATRI\n\n性格特点：\n活泼、好奇心强，嘴上逞强')
  })

  it('解析模型的总结：特质去重、限制数量与长度，缺少或不合法的项留空；无法解析或者总结是空的时抛出', () => {
    expect(parsePersonality(`好的：\n${SUMMARY}`)).toEqual(JSON.parse(SUMMARY))
    expect(parsePersonality(JSON.stringify({
      traits: ['活泼', '活泼', 3, '', 'a'.repeat(30), '二', '三', '四', '五', '六'],
      core: '  你\n很活泼  ',
      temperament: 42,
    }))).toEqual({
      traits: ['活泼', 'a'.repeat(12), '二', '三', '四', '五'],
      core: '你 很活泼',
      temperament: '',
      interaction: '',
      speech: '',
    })
    expect(() => parsePersonality('她是个活泼的女孩')).toThrow('无法解析人格的总结结果')
    // 字段名不对、内容都是空的：没有核心特质与概括，不能当成总结过了
    expect(() => parsePersonality(JSON.stringify({ 特质: ['活泼'], 概括: '你很活泼' }))).toThrow('人格的总结结果是空的')
    expect(() => parsePersonality(JSON.stringify({ traits: [], core: ' ', speech: '你说话很快' }))).toThrow('人格的总结结果是空的')
  })

  it('整理成说明：写了的项各一行，没写的不写；还没总结时为空', () => {
    expect(describePersonality(JSON.parse(SUMMARY))).toBe([
      '你的核心特质：活泼、好奇、嘴硬。你是个充满好奇心的机器人少女，最在意能不能帮上用户。',
      '情绪倾向：你被夸时会很得意，被说不行时会不服气。',
      '和用户相处：你很亲近用户，喜欢主动搭话。',
      '说话习惯：你常自称「高性能」，句子短而轻快。',
    ].join('\n'))
    expect(describePersonality({ traits: [], core: '你很安静。', temperament: '', interaction: '', speech: '' })).toBe('你很安静。')
    const fresh = createCharacterState([personalityModule], profile, NOW)
    expect(describeCharacterState(fresh, [personalityModule], { scene: 'chat', now: NOW, profile })).toBe('')
  })

  it('由人设总结：请求一次模型，结果写进说明；只有性格特点、背景故事、说话风格改了才需要重新总结', async () => {
    const model = textModel(SUMMARY)
    let state = createCharacterState([personalityModule], profile, NOW)
    expect(staleDerivations(state, [personalityModule], profile)).toEqual([personalityModule])

    state = (await deriveCharacterParts({ targets: [personalityModule], profile, model, load: () => state })).state
    expect(model.doGenerateCalls).toHaveLength(1)
    const call = model.doGenerateCalls[0]!
    expect(call.temperature).toBe(0)
    expect(call.prompt[0]).toEqual({ role: 'system', content: PERSONALITY_SYSTEM_PROMPT })
    expect(JSON.stringify(call.prompt[1])).toContain('嘴上逞强')
    expect(state.parts.personality?.data).toEqual(JSON.parse(SUMMARY))
    expect(describeCharacterState(state, [personalityModule], { scene: 'chat', now: NOW, profile })).toContain('## 人格与性格\n你的核心特质：活泼、好奇、嘴硬。')

    expect(staleDerivations(state, [personalityModule], profile)).toEqual([])
    expect(staleDerivations(state, [personalityModule], { ...profile, name: '亚托莉' })).toEqual([])
    expect(staleDerivations(state, [personalityModule], { ...profile, personality: '' })).toEqual([personalityModule])
    expect(staleDerivations(state, [personalityModule], { ...profile, background: '' })).toEqual([personalityModule])
    expect(staleDerivations(state, [personalityModule], { ...profile, speakingStyle: '' })).toEqual([personalityModule])
    // 只是首尾的空白不同，不用重新总结
    expect(staleDerivations(state, [personalityModule], { ...profile, personality: `${profile.personality}\n` })).toEqual([])
  })

  it('人设什么都没写时不请求模型，结果为空', async () => {
    const model = textModel(SUMMARY)
    const blank = { ...profile, personality: '', background: ' ', speakingStyle: '' }
    const state = createCharacterState([personalityModule], blank, NOW)
    const result = await deriveCharacterParts({ targets: [personalityModule], profile: blank, model, load: () => state })
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(result.derived).toEqual(['personality'])
    expect(result.state.parts.personality?.data).toEqual({ traits: [], core: '', temperament: '', interaction: '', speech: '' })
    expect(staleDerivations(result.state, [personalityModule], blank)).toEqual([])
  })

  it('读到版本 2 保存的总结：不空的先接着用，空的重新初始化，都要重新总结一次', () => {
    const stored = (data: unknown) => ({ parts: { personality: { version: 2, data, source: 'old' } } })
    const kept = restoreCharacterState(stored(JSON.parse(SUMMARY)), [personalityModule], profile, NOW)
    expect(kept.parts.personality?.data).toEqual(JSON.parse(SUMMARY))
    expect(staleDerivations(kept, [personalityModule], profile)).toEqual([personalityModule])

    const empty = restoreCharacterState(stored({ traits: [], core: '', temperament: '', interaction: '', speech: '' }), [personalityModule], profile, NOW)
    expect(empty.parts.personality).toEqual({ version: 3, data: { traits: [], core: '', temperament: '', interaction: '', speech: '' } })
    expect(staleDerivations(empty, [personalityModule], profile)).toEqual([personalityModule])
  })

  it('模型的输出无法解析时推导失败，保留之前的结果', async () => {
    const state = createCharacterState([personalityModule], profile, NOW)
    const result = await deriveCharacterParts({ targets: [personalityModule], profile, model: textModel('好的'), load: () => state })
    expect(result.failed).toEqual(['personality'])
    expect(result.errors).toEqual(['人格与性格（由人设推导）：无法解析人格的总结结果'])
    expect(result.state.parts.personality).toEqual(state.parts.personality)
  })
})
