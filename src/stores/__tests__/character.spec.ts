import type { CharacterProfile, CharacterTurn } from '@/character/types'
import { MockLanguageModelV3 } from 'ai/test'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const mocks = vi.hoisted(() => ({
  // 由人设推导人格（测试里不请求模型，直接由性格特点得出）
  derive: vi.fn<(profile: { personality: string }) => Promise<{ text: string }>>(async (profile) => ({ text: `你${profile.personality}` })),
}))

// 测试用的角色状态：由人设推导的人格；聊过几轮（不需要模型），以及模型给出的心情
vi.mock('@/character/modules', async () => {
  const { defineCharacterModule } = await import('@/character/engine')
  return {
    CHARACTER_MODULES: [defineCharacterModule<{ text: string }>({
      key: 'personality',
      label: '人格与性格',
      version: 1,
      initial: () => ({ text: '' }),
      describe: (state) => state.text,
      derive: {
        source: (profile: CharacterProfile) => profile.personality,
        run: (profile: CharacterProfile) => mocks.derive(profile),
      },
    }), defineCharacterModule<{ chats: number, mood: string }>({
      key: 'emotion',
      label: '情绪',
      version: 1,
      initial: () => ({ chats: 0, mood: '平静' }),
      describe: (state) => `你现在${state.mood}，你们聊过 ${state.chats} 轮`,
      observe: (state) => ({ ...state, chats: state.chats + 1 }),
      appraisal: {
        guide: '输出 {"mood": "心情"}',
        context: (state) => `现在${state.mood}`,
        apply: (state, output) => {
          const mood = (output as { mood?: unknown } | undefined)?.mood
          return typeof mood === 'string' ? { ...state, mood } : state
        },
      },
    })],
  }
})
vi.mock('@/utils/llm', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/llm')>(),
  resolveLanguageModel: () => new MockLanguageModelV3(),
}))

import { useCharacterStore } from '@/stores/character'
import { usePersonaStore } from '@/stores/persona'
import { useProvidersStore } from '@/stores/providers'

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

/** 判断心情的模型；release 之前一直不返回 */
function slowModel(text: string) {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      await gate
      return { content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }
    },
  })
  return { model, release }
}

function turn(): CharacterTurn {
  return { scene: 'chat', at: Date.now(), request: '你好', reply: '你好呀', rawReply: '你好呀', emotionTags: [], history: [], skills: [], interrupted: false }
}

beforeEach(() => {
  mocks.derive.mockImplementation(async (profile) => ({ text: `你${profile.personality}` }))
  localStorage.clear()
  setActivePinia(createPinia())
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  mocks.derive.mockClear()
})

describe('角色状态', () => {
  it('回复前读取（按场景整理成说明），回复后用这一轮更新；按人设分别保存', async () => {
    const personas = usePersonaStore()
    const character = useCharacterStore()

    const reading = (await character.read())!
    expect(reading.profile).toMatchObject({ id: 'default', name: 'ATRI' })
    expect(reading.describe('chat')).toContain('## 情绪\n你现在平静，你们聊过 0 轮')
    expect(reading.sections('proactive')).toBe('## 情绪\n你现在平静，你们聊过 0 轮')

    await character.afterTurn(reading, turn(), { model: slowModelReleased('{"emotion": {"mood": "开心"}}') })
    expect(character.current?.parts.emotion?.data).toEqual({ chats: 1, mood: '开心' })
    expect(character.current?.turns).toBe(1)
    expect(character.lastError).toBe('')

    // 换一个人设：各自的状态互不影响
    const other = personas.addPersona({ id: '', name: '小布丁', personality: '安静' })
    personas.switchPersona(other)
    expect((await character.read())!.describe('chat')).toContain('你现在平静，你们聊过 0 轮')
    expect(character.states.default!.parts.emotion?.data).toEqual({ chats: 1, mood: '开心' })
  })

  it('读取时等一会儿正在进行的更新，读到的是更新后的状态', async () => {
    const character = useCharacterStore()
    const reading = (await character.read())!
    const { model, release } = slowModel('{"emotion": {"mood": "有点困"}}')

    const update = character.afterTurn(reading, turn(), { model })
    await vi.waitFor(() => expect(character.updating).toBe(true))
    let read = false
    const next = character.read().then((value) => {
      read = true
      return value
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(read).toBe(false)

    release()
    await update
    expect(character.updating).toBe(false)
    expect((await next)!.describe('chat')).toContain('你现在有点困，你们聊过 1 轮')
  })

  it('更新的是回复前读到的那个角色：回复期间切换了人设也不会更新错', async () => {
    const personas = usePersonaStore()
    const character = useCharacterStore()
    const reading = (await character.read())!
    const other = personas.addPersona({ id: '', name: '小布丁', personality: '安静' })
    personas.switchPersona(other)

    await character.afterTurn(reading, turn())
    expect(character.states.default!.parts.emotion?.data).toEqual({ chats: 1, mood: '平静' })
    expect(character.states[other]).toBeUndefined()
  })

  it('模型判断失败时记下原因，不需要模型的更新照常保存', async () => {
    const character = useCharacterStore()
    const reading = (await character.read())!
    await character.afterTurn(reading, turn(), { model: slowModelReleased('心情不错') })
    expect(character.lastError).toBe('模型判断失败：无法解析模型的判断结果')
    expect(character.current?.parts.emotion?.data).toEqual({ chats: 1, mood: '平静' })
  })

  it('删除人设时一并删除它的状态；可以恢复成初始的样子', async () => {
    const personas = usePersonaStore()
    const character = useCharacterStore()
    const other = personas.addPersona({ id: '', name: '小布丁', personality: '安静' })
    personas.switchPersona(other)
    await character.afterTurn((await character.read())!, turn())
    expect(character.states[other]?.turns).toBe(1)

    character.reset()
    expect(character.states[other]).toMatchObject({ turns: 0, updatedAt: 0 })
    expect(character.states[other]!.parts.emotion?.data).toEqual({ chats: 0, mood: '平静' })

    personas.removePersona(other)
    await nextTick()
    expect(character.states[other]).toBeUndefined()
  })
})

describe('由人设推导', () => {
  const personality = (character: ReturnType<typeof useCharacterStore>, id = 'default') => character.states[id]?.parts.personality

  it('读取时在后台推导，完成前先用之前的结果；推导过后人设没改就不再推导', async () => {
    const personas = usePersonaStore()
    const character = useCharacterStore()
    const first = (await character.read())!
    expect(first.describe('chat')).not.toContain('人格与性格')

    await vi.waitFor(() => expect(personality(character)?.data).toEqual({ text: `你${personas.currentPersona!.personality}` }))
    expect(character.deriving).toBe(false)
    expect((await character.read())!.describe('chat')).toContain(`## 人格与性格\n你${personas.currentPersona!.personality}`)
    await character.read()
    expect(mocks.derive).toHaveBeenCalledTimes(1)
  })

  it('人设改了时（启动时也检查一次）稍等一下再推导：连续修改只推导一次，只改了不相关的内容时不推导', async () => {
    vi.useFakeTimers()
    const personas = usePersonaStore()
    const character = useCharacterStore()
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(personality(character)).toBeDefined())
    expect(mocks.derive).toHaveBeenCalledTimes(1)

    personas.updatePersona('default', { personality: '安静' })
    await vi.advanceTimersByTimeAsync(500)
    personas.updatePersona('default', { personality: '安静、害羞' })
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(personality(character)?.data).toEqual({ text: '你安静、害羞' }))
    expect(mocks.derive).toHaveBeenCalledTimes(2)

    personas.updatePersona('default', { name: '亚托莉' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.derive).toHaveBeenCalledTimes(2)
  })

  it('推导期间人设又改了：完成后按新的人设再推导一次', async () => {
    const personas = usePersonaStore()
    const character = useCharacterStore()
    let release: () => void = () => {}
    mocks.derive.mockImplementationOnce(async (profile) => {
      await new Promise<void>((resolve) => { release = resolve })
      return { text: `你${profile.personality}` }
    })
    await character.read()
    await vi.waitFor(() => expect(character.deriving).toBe(true))

    personas.updatePersona('default', { personality: '安静' })
    release()
    await vi.waitFor(() => expect(personality(character)?.data).toEqual({ text: '你安静' }))
    expect(mocks.derive).toHaveBeenCalledTimes(2)
  })

  it('推导失败时记下原因、保留之前的结果，人设没改时过一会儿再试', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const character = useCharacterStore()
    mocks.derive.mockRejectedValueOnce(new Error('网络错误'))
    await character.read()
    await vi.waitFor(() => expect(character.lastError).toBe('人格与性格（由人设推导）：网络错误'))
    expect(personality(character)).toEqual({ version: 1, data: { text: '' } })

    await character.read()
    expect(mocks.derive).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + 5 * 60_000)
    await character.read()
    await vi.waitFor(() => expect(personality(character)?.data).not.toEqual({ text: '' }))
    expect(mocks.derive).toHaveBeenCalledTimes(2)
    expect(character.lastError).toBe('')
  })

  it('推导失败后在后台自动重试，间隔逐次加长；一直失败时不再自动重试，之后读取时再试', async () => {
    vi.useFakeTimers()
    const character = useCharacterStore()
    mocks.derive.mockRejectedValue(new Error('网络错误'))
    // 启动时推导一次，失败
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.derive).toHaveBeenCalledTimes(1)
    expect(character.derivationFailure('personality')).toMatchObject({ count: 1 })
    expect(personality(character)?.source).toBeUndefined()

    // 30 秒后不用聊天也会自动再试
    await vi.advanceTimersByTimeAsync(29_000)
    expect(mocks.derive).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_200)
    expect(mocks.derive).toHaveBeenCalledTimes(2)

    // 之后的间隔翻倍：1 分钟、2 分钟、4 分钟、5 分钟（最长）；自动重试 5 次后不再自动重试
    for (const wait of [60_000, 120_000, 240_000, 300_000]) await vi.advanceTimersByTimeAsync(wait + 200)
    expect(mocks.derive).toHaveBeenCalledTimes(6)
    expect(character.derivationFailure('personality')).toEqual({ count: 6, retryAt: null })
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(mocks.derive).toHaveBeenCalledTimes(6)

    // 聊天前读取时再试；成功后清掉失败的记录
    mocks.derive.mockImplementation(async (profile) => ({ text: `你${profile.personality}` }))
    await character.read()
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.derive).toHaveBeenCalledTimes(7)
    expect(personality(character)?.data).toEqual({ text: `你${usePersonaStore().currentPersona!.personality}` })
    expect(character.derivationFailure('personality')).toBeNull()
    expect(character.lastError).toBe('')
  })

  it('换了对话模型（或者改了密钥等）时不用等到重试的时间，稍等一下就再推导', async () => {
    vi.useFakeTimers()
    const providers = useProvidersStore()
    const character = useCharacterStore()
    mocks.derive.mockRejectedValueOnce(new Error('密钥不对'))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.derive).toHaveBeenCalledTimes(1)
    expect(character.derivationFailure('personality')).not.toBeNull()

    providers.getCurrentLLMProvider()!.apiKey = 'sk-new'
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.derive).toHaveBeenCalledTimes(2)
    expect(personality(character)?.source).toBeDefined()
    expect(character.derivationFailure('personality')).toBeNull()
  })

  it('没有可用的对话模型时不推导，配置好以后读取时再推导', async () => {
    const providers = useProvidersStore()
    const character = useCharacterStore()
    const getProvider = vi.spyOn(providers, 'getCurrentLLMProvider').mockReturnValue(null)
    await character.read()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mocks.derive).not.toHaveBeenCalled()

    getProvider.mockRestore()
    await character.read()
    await vi.waitFor(() => expect(personality(character)?.source).toBeDefined())
    expect(mocks.derive).toHaveBeenCalledTimes(1)
  })

  it('界面查看此刻的状态：不保存，也不开始推导；列出还要推导的项', async () => {
    const character = useCharacterStore()
    const viewed = character.inspect()!
    expect(viewed.profile.id).toBe('default')
    expect(viewed.describe('chat')).toContain('你现在平静，你们聊过 0 轮')
    expect(character.states.default).toBeUndefined()
    expect(character.pendingDerivations()).toEqual(['personality'])
    expect(mocks.derive).not.toHaveBeenCalled()

    await character.read()
    await vi.waitFor(() => expect(personality(character)?.source).toBeDefined())
    expect(character.pendingDerivations()).toEqual([])
    expect(character.inspect()!.describe('chat')).toContain('## 人格与性格')
  })

  it('恢复成初始的样子时保留由人设推导出的项，不用重新推导', async () => {
    const character = useCharacterStore()
    const reading = (await character.read())!
    await vi.waitFor(() => expect(personality(character)?.source).toBeDefined())
    await character.afterTurn(reading, turn())
    const derived = personality(character)

    character.reset()
    expect(character.current?.parts.emotion?.data).toEqual({ chats: 0, mood: '平静' })
    expect(personality(character)).toEqual(derived)
    await character.read()
    expect(mocks.derive).toHaveBeenCalledTimes(1)
  })
})

/** 马上返回的判断模型 */
function slowModelReleased(text: string) {
  const { model, release } = slowModel(text)
  release()
  return model
}
