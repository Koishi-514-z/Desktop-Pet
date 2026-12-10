import type { Provider } from '@/stores/providers'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const mocks = vi.hoisted(() => ({
  providers: [] as Pick<Provider, 'id' | 'name' | 'category' | 'selectedModelId'>[],
  currentLLM: '',
  resolveLanguageModel: vi.fn((provider: { id: string }, modelId: string) => ({ providerId: provider.id, modelId }) as unknown),
}))

vi.mock('@/stores/providers', () => ({
  useProvidersStore: () => ({
    getProviderById: (id: string) => mocks.providers.find((provider) => provider.id === id),
    getCurrentLLMProvider: () => mocks.providers.find((provider) => provider.id === mocks.currentLLM) ?? null,
  }),
}))
vi.mock('@/utils/llm', () => ({ resolveLanguageModel: mocks.resolveLanguageModel }))

import { MODEL_ROLES, useModelsStore } from '@/stores/models'

const STORAGE_KEY = 'settings/models/choices'

function provider(id: string, selectedModelId: string, category: Provider['category'] = 'llm') {
  return { id, name: id.toUpperCase(), category, selectedModelId }
}

beforeEach(() => {
  localStorage.clear()
  mocks.providers = [provider('deepseek', 'deepseek-chat'), provider('openai', 'gpt-6.2'), provider('qwen', 'qwen-turbo'), provider('tts', 'voice-1', 'tts')]
  mocks.currentLLM = 'deepseek'
  mocks.resolveLanguageModel.mockImplementation((p: { id: string }, modelId: string) => ({ providerId: p.id, modelId }))
  setActivePinia(createPinia())
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('各部分使用的模型', () => {
  it('没有单独指定时都用对话模型', () => {
    const models = useModelsStore()
    for (const { id } of MODEL_ROLES) {
      expect(models.resolveTarget(id)).toMatchObject({ provider: { id: 'deepseek' }, modelId: 'deepseek-chat', from: 'chat' })
    }
    expect(models.resolveModel('characterAppraisal')).toEqual({ providerId: 'deepseek', modelId: 'deepseek-chat' })
  })

  it('单独指定后只影响这一部分；主动搭话判断与台词翻译没有指定时跟随意图识别', () => {
    const models = useModelsStore()
    models.setChoice('router', { providerId: 'qwen', modelId: 'qwen-flash' })
    expect(models.resolveTarget('router')).toMatchObject({ provider: { id: 'qwen' }, modelId: 'qwen-flash', from: 'router' })
    expect(models.resolveTarget('proactiveJudge')).toMatchObject({ modelId: 'qwen-flash', from: 'router' })
    expect(models.resolveTarget('speechTranslation')).toMatchObject({ modelId: 'qwen-flash', from: 'router' })
    expect(models.resolveTarget('executor')).toMatchObject({ modelId: 'deepseek-chat', from: 'chat' })

    // 自己指定的优先于跟随的部分
    models.setChoice('proactiveJudge', { providerId: 'openai', modelId: 'gpt-6.2-mini' })
    expect(models.resolveTarget('proactiveJudge')).toMatchObject({ modelId: 'gpt-6.2-mini', from: 'proactiveJudge' })
    expect(models.resolveTarget('speechTranslation')).toMatchObject({ modelId: 'qwen-flash' })

    // 改回跟随
    models.setChoice('router', null)
    expect(models.choiceOf('router')).toBeNull()
    expect(models.resolveTarget('speechTranslation')).toMatchObject({ modelId: 'deepseek-chat', from: 'chat' })
  })

  it('没有填模型 ID 时用那个 Provider 选中的模型；保存时去掉首尾空白', () => {
    const models = useModelsStore()
    models.setChoice('memoryExtract', { providerId: 'openai', modelId: '' })
    expect(models.resolveTarget('memoryExtract')).toMatchObject({ provider: { id: 'openai' }, modelId: 'gpt-6.2' })
    models.setChoice('memoryExtract', { providerId: 'openai', modelId: '  gpt-6.2-mini ' })
    expect(models.choiceOf('memoryExtract')).toEqual({ providerId: 'openai', modelId: 'gpt-6.2-mini' })
  })

  it('指定的 Provider 被删除（或不是 LLM）时标出来，改用跟随的模型', () => {
    const models = useModelsStore()
    models.setChoice('router', { providerId: 'qwen', modelId: 'qwen-flash' })
    models.setChoice('speechTranslation', { providerId: 'openai', modelId: 'gpt-6.2-mini' })
    models.setChoice('vision', { providerId: 'tts', modelId: 'voice-1' })
    mocks.providers = mocks.providers.filter((p) => p.id !== 'openai')

    expect(models.isChoiceMissing('speechTranslation')).toBe(true)
    expect(models.resolveTarget('speechTranslation')).toMatchObject({ modelId: 'qwen-flash', from: 'router' })
    expect(models.isChoiceMissing('vision')).toBe(true)
    expect(models.resolveTarget('vision')).toMatchObject({ from: 'chat' })
    expect(models.isChoiceMissing('router')).toBe(false)
  })

  it('没有对话模型、也没有指定时没有可用的模型', () => {
    mocks.currentLLM = ''
    const models = useModelsStore()
    expect(models.resolveTarget('executor')).toBeNull()
    expect(models.resolveModel('executor')).toBeNull()
    // 单独指定了的部分照常可用
    models.setChoice('executor', { providerId: 'openai', modelId: 'gpt-6.2' })
    expect(models.resolveModel('executor')).toEqual({ providerId: 'openai', modelId: 'gpt-6.2' })
  })

  it('创建模型出错时：resolveModel 抛出，tryResolveModel 返回 null', () => {
    const models = useModelsStore()
    mocks.resolveLanguageModel.mockImplementation(() => {
      throw new Error('协议 xxx 暂不支持对话')
    })
    expect(() => models.resolveModel('memoryExtract')).toThrow('暂不支持对话')
    expect(models.tryResolveModel('memoryExtract')).toBeNull()
  })

  it('设置保存在本地，重新打开后还在', async () => {
    useModelsStore().setChoice('characterAppraisal', { providerId: 'qwen', modelId: 'qwen-turbo' })
    await nextTick()
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({ characterAppraisal: { providerId: 'qwen', modelId: 'qwen-turbo' } })

    setActivePinia(createPinia())
    expect(useModelsStore().resolveTarget('characterAppraisal')).toMatchObject({ modelId: 'qwen-turbo' })
  })

  it('第一次打开时搬过来 Agent 设置中的意图识别、识图、听声音模型，并删掉旧的设置', () => {
    localStorage.setItem('settings/agent/routerModel', JSON.stringify({ providerId: 'qwen', modelId: 'qwen-flash' }))
    localStorage.setItem('settings/agent/visionModel', JSON.stringify({ providerId: 'openai', modelId: 'gpt-6.2' }))
    localStorage.setItem('settings/agent/audioModel', 'null')

    const models = useModelsStore()
    expect(models.choices).toEqual({
      router: { providerId: 'qwen', modelId: 'qwen-flash' },
      vision: { providerId: 'openai', modelId: 'gpt-6.2' },
    })
    expect(localStorage.getItem('settings/agent/routerModel')).toBeNull()
    expect(localStorage.getItem('settings/agent/visionModel')).toBeNull()
    expect(localStorage.getItem('settings/agent/audioModel')).toBeNull()
  })

  it('已经有新的设置时不再搬旧的', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ executor: { providerId: 'openai', modelId: 'gpt-6.2' } }))
    localStorage.setItem('settings/agent/routerModel', JSON.stringify({ providerId: 'qwen', modelId: 'qwen-flash' }))

    const models = useModelsStore()
    expect(models.choices).toEqual({ executor: { providerId: 'openai', modelId: 'gpt-6.2' } })
    expect(localStorage.getItem('settings/agent/routerModel')).toBeNull()
  })
})
