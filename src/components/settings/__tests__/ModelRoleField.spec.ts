import type { VueWrapper } from '@vue/test-utils'
import type { ProviderModel, ProviderRatings } from '@/stores/providers'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, reactive } from 'vue'
import ModelRoleField from '@/components/settings/ModelRoleField.vue'
import { useModelsStore } from '@/stores/models'

interface FakeProvider {
  id: string
  name: string
  category: 'llm'
  selectedModelId: string
  models: ProviderModel[]
  ratings?: ProviderRatings
}

// 用简单的响应式列表代替 provider store（不发请求、不读密钥）
const fake = vi.hoisted(() => ({
  providers: [] as FakeProvider[],
  currentLLM: '',
}))

vi.mock('@/stores/providers', () => ({
  useProvidersStore: () => ({
    getLLMProviders: () => fake.providers,
    getProviderById: (id: string) => fake.providers.find((provider) => provider.id === id),
    getCurrentLLMProvider: () => fake.providers.find((provider) => provider.id === fake.currentLLM) ?? null,
  }),
  getRating: (provider: FakeProvider, kind: 'models' | 'voices', id: string) => provider.ratings?.[kind]?.[id] ?? 0,
}))
vi.mock('@/utils/llm', () => ({ resolveLanguageModel: vi.fn<() => unknown>(() => ({})) }))

const MODEL_SELECT = 'select[aria-label="意图识别使用的模型"]'
const PROVIDER_SELECT = 'select[aria-label="意图识别使用的 Provider"]'
const MODEL_INPUT = 'input[aria-label="意图识别使用的模型"]'

let wrapper: VueWrapper | undefined

function mountField() {
  wrapper = mount(ModelRoleField, { props: { role: 'router', desc: '判断是闲聊还是任务' }, attachTo: document.body })
  return wrapper
}

function optionTexts(w: VueWrapper) {
  return w.find(MODEL_SELECT).findAll('option').map((option) => option.text())
}

beforeEach(() => {
  localStorage.clear()
  fake.providers = reactive<FakeProvider[]>([
    { id: 'deepseek', name: 'DeepSeek', category: 'llm', selectedModelId: 'deepseek-chat', models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }] },
    {
      id: 'openai',
      name: 'OpenAI',
      category: 'llm',
      selectedModelId: 'gpt-a',
      models: [{ id: 'gpt-a', name: 'GPT A' }, { id: 'gpt-b', name: 'GPT B' }, { id: 'gpt-c', name: '' }],
      ratings: { models: { 'gpt-b': 4 } },
    },
    { id: 'local', name: 'Local', category: 'llm', selectedModelId: '', models: [] },
  ])
  fake.currentLLM = 'deepseek'
  setActivePinia(createPinia())
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
})

describe('ModelRoleField 选择模型', () => {
  it('跟随时不显示模型选择；选了服务商后先填上它选中的模型', async () => {
    const w = mountField()
    expect(w.find(MODEL_SELECT).exists()).toBe(false)

    await w.find(PROVIDER_SELECT).setValue('openai')
    expect(useModelsStore().choiceOf('router')).toEqual({ providerId: 'openai', modelId: 'gpt-a' })
    expect((w.find(MODEL_SELECT).element as HTMLSelectElement).value).toBe('gpt-a')
  })

  it('下拉框列出这个服务商的全部模型（带评分，没有名称时显示 ID），选择后保存', async () => {
    useModelsStore().setChoice('router', { providerId: 'openai', modelId: 'gpt-a' })
    const w = mountField()
    expect(optionTexts(w)).toEqual(['GPT A', 'GPT B ★4', 'gpt-c', '手动输入模型 ID…'])

    await w.find(MODEL_SELECT).setValue('gpt-b')
    expect(useModelsStore().choiceOf('router')?.modelId).toBe('gpt-b')
    expect(w.find('.setting-desc.target').text()).toBe('现在使用：OpenAI · gpt-b')
  })

  it('还没有选择模型时显示「选择模型」', async () => {
    fake.providers[1]!.selectedModelId = ''
    const w = mountField()
    await w.find(PROVIDER_SELECT).setValue('openai')
    const first = w.find(MODEL_SELECT).find('option')
    expect(first.text()).toBe('选择模型')
    expect(first.attributes('disabled')).toBeDefined()
    expect((w.find(MODEL_SELECT).element as HTMLSelectElement).value).toBe('')
  })

  it('手动输入列表里没有的 ID：输入完回到下拉框，并显示这个 ID', async () => {
    useModelsStore().setChoice('router', { providerId: 'openai', modelId: 'gpt-a' })
    const w = mountField()

    await w.find(MODEL_SELECT).setValue('__manual-entry__')
    await nextTick()
    const input = w.find(MODEL_INPUT)
    expect(document.activeElement).toBe(input.element)
    // 原来的 ID 没有被改掉
    expect(useModelsStore().choiceOf('router')?.modelId).toBe('gpt-a')

    ;(input.element as HTMLInputElement).value = 'gpt-preview'
    await input.trigger('change')
    expect(useModelsStore().choiceOf('router')?.modelId).toBe('gpt-preview')
    expect(w.find(MODEL_INPUT).exists()).toBe(false)
    expect((w.find(MODEL_SELECT).element as HTMLSelectElement).value).toBe('gpt-preview')
    expect(optionTexts(w)).toContain('gpt-preview（不在列表中）')

    // 换回列表里的模型后，不在列表中的那一项就没有了
    await w.find(MODEL_SELECT).setValue('gpt-a')
    expect(optionTexts(w)).toEqual(['GPT A', 'GPT B ★4', 'gpt-c', '手动输入模型 ID…'])
  })

  it('手动输入时按 Esc 或点「列表」不保存，回到下拉框', async () => {
    useModelsStore().setChoice('router', { providerId: 'openai', modelId: 'gpt-a' })
    const w = mountField()

    await w.find(MODEL_SELECT).setValue('__manual-entry__')
    ;(w.find(MODEL_INPUT).element as HTMLInputElement).value = 'typo'
    await w.find(MODEL_INPUT).trigger('keydown', { key: 'Escape' })
    expect(w.find(MODEL_INPUT).exists()).toBe(false)
    expect(useModelsStore().choiceOf('router')?.modelId).toBe('gpt-a')

    await w.find(MODEL_SELECT).setValue('__manual-entry__')
    await w.find('.back-to-list').trigger('click')
    expect(w.find(MODEL_SELECT).exists()).toBe(true)
    expect(useModelsStore().choiceOf('router')?.modelId).toBe('gpt-a')
  })

  it('没有读取到模型列表时只能手动输入', async () => {
    const w = mountField()
    await w.find(PROVIDER_SELECT).setValue('local')
    expect(w.find(MODEL_SELECT).exists()).toBe(false)
    expect(w.find('.back-to-list').exists()).toBe(false)

    const input = w.find(MODEL_INPUT)
    ;(input.element as HTMLInputElement).value = 'qwen3:8b'
    await input.trigger('change')
    expect(useModelsStore().choiceOf('router')).toEqual({ providerId: 'local', modelId: 'qwen3:8b' })
    // 仍然是输入框
    expect((w.find(MODEL_INPUT).element as HTMLInputElement).value).toBe('qwen3:8b')
  })

  it('换服务商时退出手动输入', async () => {
    useModelsStore().setChoice('router', { providerId: 'openai', modelId: 'gpt-a' })
    const w = mountField()
    await w.find(MODEL_SELECT).setValue('__manual-entry__')
    expect(w.find(MODEL_INPUT).exists()).toBe(true)

    await w.find(PROVIDER_SELECT).setValue('deepseek')
    expect(w.find(MODEL_INPUT).exists()).toBe(false)
    expect(optionTexts(w)).toEqual(['deepseek-chat', '手动输入模型 ID…'])
  })
})
