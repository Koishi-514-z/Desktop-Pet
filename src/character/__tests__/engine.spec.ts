import type { CharacterModule, CharacterProfile, CharacterState, CharacterTurn } from '@/character/types'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import {
  advanceCharacterState,
  applyTurn,
  buildAppraisalPrompt,
  buildAppraisalSystemPrompt,
  CHARACTER_STATE_HEADER,
  collectAppraisals,
  createCharacterState,
  defineCharacterModule,
  deriveCharacterParts,
  describeCharacterSections,
  describeCharacterState,
  fingerprint,
  resetCharacterState,
  restoreCharacterState,
  staleDerivations,
  updateCharacterState,
} from '@/character/engine'
import { CHARACTER_MODULES } from '@/character/modules'

const MINUTE = 60_000
const NOW = new Date(2026, 11, 6, 15, 0).getTime()

const profile: CharacterProfile = { id: 'atri', name: 'ATRI', personality: '活泼、温柔', background: '', speakingStyle: '' }

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

function textModel(text: string | (() => Promise<string>)) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: 'text', text: typeof text === 'string' ? text : await text() }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
      warnings: [],
    }),
  })
}

function turn(patch: Partial<CharacterTurn> = {}): CharacterTurn {
  return {
    scene: 'chat',
    at: NOW,
    request: '今天被老板夸了！',
    reply: '真的吗？太好了！',
    rawReply: '[happy] 真的吗？太好了！',
    emotionTags: ['happy'],
    history: [],
    skills: [],
    interrupted: false,
    ...patch,
  }
}

// 测试用的情绪：心情的分数，每分钟回落 1 分；由模型判断这一轮的变化
interface Mood { score: number, reason: string }
const moodModule = defineCharacterModule<Mood>({
  key: 'emotion',
  label: '情绪',
  version: 2,
  initial: () => ({ score: 0, reason: '' }),
  restore: (stored, version) => version === 1 && typeof stored === 'number' ? { score: stored, reason: '' } : null,
  advance: (state, { now, since }) => ({ ...state, score: Math.max(0, state.score - Math.floor((now - since) / MINUTE)) }),
  describe: (state) => state.score > 0 ? `你现在心情不错（${state.score} 分），因为${state.reason}` : '',
  appraisal: {
    guide: '输出 {"delta": 数字, "reason": "原因"}',
    context: (state) => `现在 ${state.score} 分`,
    apply: (state, output) => {
      const { delta, reason } = (output ?? {}) as { delta?: unknown, reason?: unknown }
      return typeof delta === 'number' ? { score: state.score + delta, reason: typeof reason === 'string' ? reason : state.reason } : state
    },
  },
})

// 测试用的关系：不需要模型，记下聊过几轮
interface Bond { chats: number }
const bondModule = defineCharacterModule<Bond>({
  key: 'relationship',
  label: '和用户的关系',
  version: 1,
  initial: () => ({ chats: 0 }),
  describe: (state) => `你们聊过 ${state.chats} 轮了`,
  observe: (state) => ({ chats: state.chats + 1 }),
})

const modules = [moodModule, bondModule]
const dataOf = (state: CharacterState, key: 'emotion' | 'relationship') => state.parts[key]!.data

describe('新建与读取', () => {
  it('新建时每一项都是初始状态，记下数据的版本', () => {
    const state = createCharacterState(modules, profile, NOW)
    expect(state).toEqual({
      parts: { emotion: { version: 2, data: { score: 0, reason: '' } }, relationship: { version: 1, data: { chats: 0 } } },
      advancedAt: NOW,
      updatedAt: 0,
      turns: 0,
    })
  })

  it('补全与迁移：版本相同的原样使用，旧版本交给 restore，迁移不了或缺少的重新初始化，已经不存在的项去掉', () => {
    const stored = {
      parts: { emotion: { version: 1, data: 3 }, goals: { version: 1, data: { list: [] } } },
      advancedAt: NOW - MINUTE,
      updatedAt: NOW - MINUTE,
      turns: 5,
    }
    const state = restoreCharacterState(stored, modules, profile, NOW)
    expect(state.parts).toEqual({ emotion: { version: 2, data: { score: 3, reason: '' } }, relationship: { version: 1, data: { chats: 0 } } })
    expect(state).toMatchObject({ advancedAt: NOW - MINUTE, updatedAt: NOW - MINUTE, turns: 5 })

    // 迁移不了（restore 返回 null）时重新初始化；版本相同时不经过 restore
    expect(restoreCharacterState({ parts: { emotion: { version: 1, data: 'bad' } } }, modules, profile, NOW).parts.emotion!.data).toEqual({ score: 0, reason: '' })
    const current = { parts: { emotion: { version: 2, data: { score: 7, reason: '吃到了布丁' } } } }
    expect(restoreCharacterState(current, modules, profile, NOW).parts.emotion!.data).toEqual({ score: 7, reason: '吃到了布丁' })
  })

  it('没有保存过或者数据损坏时新建', () => {
    expect(restoreCharacterState(undefined, modules, profile, NOW)).toEqual(createCharacterState(modules, profile, NOW))
    expect(restoreCharacterState('坏掉的数据', modules, profile, NOW)).toEqual(createCharacterState(modules, profile, NOW))
  })

  it('按经过的时间推进；时间没有往前走时不变', () => {
    const state = restoreCharacterState({ parts: { emotion: { version: 2, data: { score: 5, reason: '被夸了' } } }, advancedAt: NOW }, modules, profile, NOW)
    const advanced = advanceCharacterState(state, modules, profile, NOW + 3 * MINUTE)
    expect(dataOf(advanced, 'emotion')).toEqual({ score: 2, reason: '被夸了' })
    expect(advanced.advancedAt).toBe(NOW + 3 * MINUTE)
    expect(advanceCharacterState(advanced, modules, profile, NOW)).toBe(advanced)
  })

  it('一项出错时这一项保持原样，其他项照常', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broken = defineCharacterModule<{ value: number }>({
      key: 'goals',
      label: '小目标',
      version: 1,
      initial: () => ({ value: 1 }),
      advance: () => { throw new Error('推进失败') },
      describe: () => { throw new Error('整理失败') },
    })
    const all = [moodModule, broken]
    const state = restoreCharacterState({ parts: { emotion: { version: 2, data: { score: 5, reason: '被夸了' } } }, advancedAt: NOW }, all, profile, NOW)
    const advanced = advanceCharacterState(state, all, profile, NOW + MINUTE)
    expect(dataOf(advanced, 'emotion')).toEqual({ score: 4, reason: '被夸了' })
    expect(advanced.parts.goals!.data).toEqual({ value: 1 })
    expect(describeCharacterSections(advanced, all, { scene: 'chat', now: NOW, profile })).toBe('## 情绪\n你现在心情不错（4 分），因为被夸了')
  })
})

describe('整理成说明', () => {
  it('按模块的顺序，每一项一个小标题；没有要说的项不写', () => {
    const state = restoreCharacterState({ parts: { emotion: { version: 2, data: { score: 5, reason: '被夸了' } }, relationship: { version: 1, data: { chats: 3 } } } }, modules, profile, NOW)
    const text = describeCharacterState(state, modules, { scene: 'chat', now: NOW, profile })
    expect(text.startsWith(`${CHARACTER_STATE_HEADER}\n`)).toBe(true)
    expect(text).toContain('## 情绪\n你现在心情不错（5 分），因为被夸了\n\n## 和用户的关系\n你们聊过 3 轮了')

    const calm = restoreCharacterState({ parts: { relationship: { version: 1, data: { chats: 3 } } } }, modules, profile, NOW)
    expect(describeCharacterSections(calm, modules, { scene: 'chat', now: NOW, profile })).toBe('## 和用户的关系\n你们聊过 3 轮了')
  })

  it('内置的各项：新角色写时间与作息、情绪（普通的基准）和关系（还没聊过天），人格还没推导、占位的项不写', () => {
    const state = createCharacterState(CHARACTER_MODULES, profile, NOW)
    expect(Object.keys(state.parts)).toEqual(['personality', 'circadian', 'emotion', 'relationship', 'preferences', 'currentActivity', 'goals'])
    for (const scene of ['chat', 'task', 'proactive', 'event'] as const) {
      const sections = describeCharacterSections(state, CHARACTER_MODULES, { scene, now: NOW, profile })
      expect(sections.match(/^## .+$/gm)).toEqual(['## 时间与作息', '## 情绪', '## 和用户的关系'])
      expect(sections).toContain('## 时间与作息\n现在是 ')
      expect(sections).toContain('## 情绪\n你现在心情不错，')
      expect(sections).toContain('## 和用户的关系\n你们还没有在这里聊过天。你们还很陌生，你对用户挺有好感。')
    }
  })
})

describe('用一轮回复更新', () => {
  it('不需要模型的更新与模型的判断都落地；所有要判断的项合在一次请求里', async () => {
    let saved = createCharacterState(modules, profile, NOW)
    const model = textModel('{"emotion": {"delta": 4, "reason": "用户被老板夸了"}}')
    const result = await updateCharacterState({ modules, turn: turn(), profile, load: () => saved, model, now: () => NOW })
    saved = result.state

    expect(model.doGenerateCalls).toHaveLength(1)
    expect(result.appraised).toEqual(['emotion'])
    expect(result.errors).toEqual([])
    expect(dataOf(saved, 'emotion')).toEqual({ score: 4, reason: '用户被老板夸了' })
    expect(dataOf(saved, 'relationship')).toEqual({ chats: 1 })
    expect(saved).toMatchObject({ updatedAt: NOW, turns: 1 })

    // 请求中有角色设定、要判断的项与这一轮的对话
    const prompt = JSON.stringify(model.doGenerateCalls[0]!.prompt)
    expect(prompt).toContain('## 情绪（emotion）')
    expect(prompt).toContain('现在 0 分')
    expect(prompt).toContain('用户：今天被老板夸了！')
    expect(prompt).toContain('ATRI：真的吗？太好了！')
  })

  it('没有要模型判断的项、或者没有模型时不发请求，只做不需要模型的更新', async () => {
    const saved = createCharacterState(modules, profile, NOW)
    const model = textModel('{}')
    const silent = defineCharacterModule<Mood>({ ...(moodModule as CharacterModule<Mood>), appraisal: { ...(moodModule as CharacterModule<Mood>).appraisal!, context: () => '' } })

    const first = await updateCharacterState({ modules: [silent, bondModule], turn: turn(), profile, load: () => saved, model, now: () => NOW })
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(first.appraised).toEqual([])
    expect(dataOf(first.state, 'relationship')).toEqual({ chats: 1 })

    const second = await updateCharacterState({ modules, turn: turn(), profile, load: () => saved, model: null, now: () => NOW })
    expect(dataOf(second.state, 'relationship')).toEqual({ chats: 1 })
    expect(dataOf(second.state, 'emotion')).toEqual({ score: 0, reason: '' })
  })

  it('模型的输出无法解析或请求失败时记下原因，不需要模型的更新照常落地', async () => {
    const saved = createCharacterState(modules, profile, NOW)
    const unparsable = await updateCharacterState({ modules, turn: turn(), profile, load: () => saved, model: textModel('心情变好了'), now: () => NOW })
    expect(unparsable.errors).toEqual(['模型判断失败：无法解析模型的判断结果'])
    expect(unparsable.appraised).toEqual([])
    expect(dataOf(unparsable.state, 'relationship')).toEqual({ chats: 1 })
    expect(unparsable.state.turns).toBe(1)

    const failing = new MockLanguageModelV3({ doGenerate: async () => { throw new Error('限流了') } })
    const failed = await updateCharacterState({ modules, turn: turn(), profile, load: () => saved, model: failing, now: () => NOW })
    expect(failed.errors[0]).toContain('限流了')
    expect(dataOf(failed.state, 'emotion')).toEqual({ score: 0, reason: '' })
  })

  it('一项按判断更新时出错，不影响其他项', async () => {
    const broken = defineCharacterModule<{ value: number }>({
      key: 'goals',
      label: '小目标',
      version: 1,
      initial: () => ({ value: 1 }),
      describe: () => '',
      appraisal: { guide: '输出数字', context: () => '现在 1', apply: () => { throw new Error('格式不对') } },
    })
    const saved = createCharacterState([moodModule, broken], profile, NOW)
    const result = await updateCharacterState({
      modules: [moodModule, broken],
      turn: turn(),
      profile,
      load: () => saved,
      model: textModel('{"emotion": {"delta": 2}, "goals": "abc"}'),
      now: () => NOW,
    })
    expect(result.errors).toEqual(['小目标（按判断更新）：格式不对'])
    expect(dataOf(result.state, 'emotion')).toEqual({ score: 2, reason: '' })
    expect(result.state.parts.goals!.data).toEqual({ value: 1 })
  })

  it('等模型判断期间有新的读取时，在最新保存的状态上落地，不会覆盖掉', async () => {
    let saved = restoreCharacterState({ parts: { emotion: { version: 2, data: { score: 10, reason: '被夸了' } } }, advancedAt: NOW }, modules, profile, NOW)
    let clock = NOW
    const model = textModel(async () => {
      // 判断期间过了 5 分钟，期间读取过一次（按时间推进并保存）
      clock = NOW + 5 * MINUTE
      saved = advanceCharacterState(saved, modules, profile, clock)
      return '{"emotion": {"delta": 1}}'
    })
    const result = await updateCharacterState({ modules, turn: turn(), profile, load: () => saved, model, now: () => clock })
    // 10 分回落 5 分，再加上这一轮的 1 分；不会再按旧的时间推进一次
    expect(dataOf(result.state, 'emotion')).toEqual({ score: 6, reason: '被夸了' })
    expect(result.state.advancedAt).toBe(NOW + 5 * MINUTE)
  })

  it('applyTurn 只更新被问到的项', () => {
    const state = createCharacterState(modules, profile, NOW)
    const next = applyTurn(state, modules, turn(), { now: NOW, profile }, { keys: [], output: { emotion: { delta: 3 } } })
    expect(dataOf(next, 'emotion')).toEqual({ score: 0, reason: '' })
  })
})

describe('交给模型的内容', () => {
  // 要模型判断亲密度的关系（只用来检查提示的内容）
  const judgedBond = defineCharacterModule<Bond>({
    ...(bondModule as CharacterModule<Bond>),
    appraisal: { guide: '输出亲密度的变化', context: (state) => `聊过 ${state.chats} 轮`, apply: (state) => state },
  })
  const requests = [
    { module: moodModule, context: '现在 3 分' },
    { module: judgedBond, context: '聊过 5 轮' },
  ]

  it('系统提示：角色设定、判断原则、每一项的判断要求、输出的 JSON 格式；不含各项现在的状态', () => {
    const text = buildAppraisalSystemPrompt(profile, requests)
    expect(text).toContain('你是桌宠「ATRI」的角色认知模块')
    expect(text).toContain('- 性格特点：活泼、温柔')
    expect(text).not.toContain('背景故事')
    expect(text).toContain('## 情绪（emotion）\n输出 {"delta": 数字, "reason": "原因"}\n\n## 和用户的关系（relationship）\n输出亲密度的变化')
    expect(text).toContain('{"emotion": ..., "relationship": ...}')
    expect(text.indexOf('# 判断原则')).toBeLessThan(text.indexOf('# 要判断的内容'))
    expect(text).not.toContain('现在 3 分')
    expect(text).not.toContain('聊过 5 轮')
  })

  it('这一轮的内容：先是各项现在的状态，再是这一轮', () => {
    const prompt = buildAppraisalPrompt(profile, turn(), requests)
    expect(prompt.startsWith('# 角色现在的状态\n## 情绪（emotion）\n现在 3 分\n\n## 和用户的关系（relationship）\n聊过 5 轮\n\n# 这一轮\n')).toBe(true)
  })

  it('系统提示每轮都相同（提示词缓存才能命中）：状态、时间、这一轮变了也不变；偶尔多判断的项排在后面，前面的部分不变', () => {
    const state = createCharacterState(CHARACTER_MODULES, profile, NOW)
    const system = (at: number, patch: Partial<CharacterTurn> = {}) => {
      const later = advanceCharacterState(state, CHARACTER_MODULES, profile, at)
      const ctx = { now: at, profile }
      return buildAppraisalSystemPrompt(profile, collectAppraisals(later, CHARACTER_MODULES, turn({ at, ...patch }), ctx))
    }
    const first = system(NOW)
    expect(first).toContain('## 情绪（emotion）')
    expect(first).toContain('## 和用户的关系（relationship）')
    expect(system(NOW + 3 * 60 * MINUTE, { request: '晚上好', reply: '晚上好呀', emotionTags: [] })).toBe(first)
    // 主动搭话时只判断情绪：系统提示是平时的开头部分
    const proactive = system(NOW, { scene: 'proactive' })
    expect(proactive).not.toContain('## 和用户的关系（relationship）')
    const head = proactive.slice(0, proactive.indexOf('# 输出格式'))
    expect(first.startsWith(head)).toBe(true)
  })

  it('这一轮：场景、之前的对话、事件或用户的话、角色的回复、被打断', () => {
    const chat = buildAppraisalPrompt(profile, turn({
      scene: 'task',
      skills: ['weather'],
      history: [{ role: 'user', content: '早上好' }, { role: 'assistant', content: '早呀' }],
    }), [])
    expect(chat).toBe([
      '# 这一轮\n场景：帮用户完成任务后回复，用到的技能：weather',
      '之前的对话：\n用户：早上好\nATRI：早呀',
      '这一轮：\n用户：今天被老板夸了！\nATRI：真的吗？太好了！',
    ].join('\n\n'))

    const proactive = buildAppraisalPrompt(profile, turn({ scene: 'proactive', trigger: '午饭时间', request: '到了午饭时间', reply: '该吃饭啦', interrupted: true }), [])
    expect(proactive).toContain('场景：主动找用户说话')
    expect(proactive).toContain('（午饭时间：到了午饭时间）\nATRI：该吃饭啦（话没说完就被用户打断了）')
  })
})

// 测试用的人格：由人设的性格特点推导（名字改了不用重新推导）
interface Persona { summary: string }
function personaModule(run: (profile: CharacterProfile) => Promise<Persona>) {
  return defineCharacterModule<Persona>({
    key: 'personality',
    label: '人格与性格',
    version: 1,
    initial: () => ({ summary: '' }),
    describe: (state) => state.summary,
    derive: { source: (p) => fingerprint(p.personality), run },
  })
}

describe('由人设推导', () => {
  it('指纹：内容相同时相同，不同时不同', () => {
    expect(fingerprint('活泼')).toBe(fingerprint('活泼'))
    expect(fingerprint('活泼')).not.toBe(fingerprint('安静'))
    expect(fingerprint('')).toMatch(/^[0-9a-f]{8}$/)
  })

  it('还没推导过、或者推导依据的人设内容变了时需要重新推导；其他改动不用', () => {
    const persona = personaModule(async () => ({ summary: '' }))
    const all = [persona, ...modules]
    const fresh = createCharacterState(all, profile, NOW)
    expect(staleDerivations(fresh, all, profile)).toEqual([persona])

    const derived: CharacterState = { ...fresh, parts: { ...fresh.parts, personality: { version: 1, data: { summary: '活泼' }, source: fingerprint(profile.personality) } } }
    expect(staleDerivations(derived, all, profile)).toEqual([])
    expect(staleDerivations(derived, all, { ...profile, name: '亚托莉', background: '新的背景' })).toEqual([])
    expect(staleDerivations(derived, all, { ...profile, personality: '安静' })).toEqual([persona])
  })

  it('推导的结果与依据的人设指纹一起保存，在最新保存的状态上落地', async () => {
    const model = textModel('')
    const persona = personaModule(async (p) => ({ summary: `你${p.personality}` }))
    const all = [persona, ...modules]
    let saved = createCharacterState(all, profile, NOW)

    const result = await deriveCharacterParts({
      targets: [persona],
      profile,
      model,
      // 推导期间聊了一轮
      load: () => applyTurn(saved, all, turn(), { now: NOW + MINUTE, profile }, null),
    })
    saved = result.state
    expect(result).toMatchObject({ derived: ['personality'], failed: [], errors: [] })
    expect(saved.parts.personality).toEqual({ version: 1, data: { summary: '你活泼、温柔' }, source: fingerprint(profile.personality) })
    expect(dataOf(saved, 'relationship')).toEqual({ chats: 1 })
    expect(describeCharacterSections(saved, all, { scene: 'chat', now: NOW, profile })).toContain('## 人格与性格\n你活泼、温柔')

    // 推进、更新时都保留指纹，不会被当成需要重新推导
    const later = applyTurn(advanceCharacterState(saved, all, profile, NOW + 5 * MINUTE), all, turn(), { now: NOW + 5 * MINUTE, profile }, null)
    expect(later.parts.personality?.source).toBe(fingerprint(profile.personality))
    expect(staleDerivations(later, all, profile)).toEqual([])
    // 重新读取保存的状态时也一样
    expect(restoreCharacterState(JSON.parse(JSON.stringify(later)), all, profile, NOW).parts.personality?.source).toBe(fingerprint(profile.personality))
  })

  it('推导失败时保留之前的结果，记下原因', async () => {
    const persona = personaModule(async () => { throw new Error('网络错误') })
    const before = { ...createCharacterState([persona], profile, NOW) }
    before.parts.personality = { version: 1, data: { summary: '你活泼' }, source: 'old' }

    const result = await deriveCharacterParts({ targets: [persona], profile, model: textModel(''), load: () => before })
    expect(result).toMatchObject({ derived: [], failed: ['personality'], errors: ['人格与性格（由人设推导）：网络错误'] })
    expect(result.state.parts.personality).toEqual({ version: 1, data: { summary: '你活泼' }, source: 'old' })
    expect(staleDerivations(result.state, [persona], profile)).toEqual([persona])
  })

  it('多项因为同一个原因失败时合并成一条，按模块顺序', async () => {
    const failing = (key: 'personality' | 'preferences' | 'relationship', label: string, reason: string, delay: number) => defineCharacterModule<Persona>({
      key,
      label,
      version: 1,
      initial: () => ({ summary: '' }),
      describe: () => '',
      derive: {
        source: (p) => fingerprint(p.personality),
        run: async () => {
          await new Promise((resolve) => setTimeout(resolve, delay))
          throw new Error(reason)
        },
      },
    })
    // 后面的先失败：顺序仍然按模块
    const targets = [
      failing('personality', '人格与性格', '接口返回 HTTP 401', 20),
      failing('preferences', '喜好', '超时', 10),
      failing('relationship', '和用户的关系', '接口返回 HTTP 401', 0),
    ]
    const result = await deriveCharacterParts({ targets, profile, model: textModel(''), load: () => createCharacterState(targets, profile, NOW) })
    expect(result.failed).toEqual(['personality', 'preferences', 'relationship'])
    expect(result.errors).toEqual(['人格与性格、和用户的关系（由人设推导）：接口返回 HTTP 401', '喜好（由人设推导）：超时'])
  })

  it('只有一部分由人设推导的项：交给 apply 放进最新的状态，保留随对话变化的部分；apply 出错时算推导失败', async () => {
    // 基准由人设推导，此刻的分数随对话变化
    const partial = (apply: (state: Mood, derived: Mood) => Mood) => defineCharacterModule<Mood>({
      key: 'emotion',
      label: '情绪',
      version: 2,
      initial: () => ({ score: 0, reason: '' }),
      describe: () => '',
      derive: { source: (p) => fingerprint(p.personality), run: async () => ({ score: 0, reason: '天生乐观' }), apply },
    })
    const module = partial((state, derived) => ({ ...state, reason: derived.reason }))
    const saved = createCharacterState([module], profile, NOW)
    saved.parts.emotion = { version: 2, data: { score: 7, reason: '' } }

    const result = await deriveCharacterParts({ targets: [module], profile, model: textModel(''), load: () => saved })
    expect(result.derived).toEqual(['emotion'])
    expect(result.state.parts.emotion).toEqual({ version: 2, data: { score: 7, reason: '天生乐观' }, source: fingerprint(profile.personality) })

    const broken = partial(() => { throw new Error('数据不对') })
    const failed = await deriveCharacterParts({ targets: [broken], profile, model: textModel(''), load: () => saved })
    expect(failed).toMatchObject({ derived: [], failed: ['emotion'], errors: ['情绪（由人设推导）：数据不对'] })
    expect(failed.state.parts.emotion).toEqual({ version: 2, data: { score: 7, reason: '' } })
  })
})

describe('恢复成初始的样子', () => {
  it('有 reset 的项交给它（保留推导时的指纹），由人设推导的项原样保留，其他项重新初始化', () => {
    const persona = personaModule(async () => ({ summary: '' }))
    const resettable = defineCharacterModule<Mood>({ ...moodModule as CharacterModule<Mood>, reset: (state) => ({ ...state, score: 0 }) })
    const all = [persona, resettable, bondModule]
    const saved: CharacterState = {
      parts: {
        personality: { version: 1, data: { summary: '你活泼' }, source: 'p' },
        emotion: { version: 2, data: { score: 9, reason: '被夸了' }, source: 'e' },
        relationship: { version: 1, data: { chats: 5 } },
      },
      advancedAt: NOW,
      updatedAt: NOW,
      turns: 5,
    }

    const reset = resetCharacterState(saved, all, profile, NOW + MINUTE)
    expect(reset).toEqual({
      parts: {
        personality: { version: 1, data: { summary: '你活泼' }, source: 'p' },
        emotion: { version: 2, data: { score: 0, reason: '被夸了' }, source: 'e' },
        relationship: { version: 1, data: { chats: 0 } },
      },
      advancedAt: NOW + MINUTE,
      updatedAt: 0,
      turns: 0,
    })
  })
})
