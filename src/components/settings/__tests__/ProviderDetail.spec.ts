import type { ImportVoiceOptions, Provider, ProviderLoras, ProviderVoice, UploadVoiceOptions } from '@/stores/providers'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent } from 'vue'
import ProviderDetail from '@/components/settings/ProviderDetail.vue'
import { useProvidersStore } from '@/stores/providers'

// 不发出请求
vi.mock('@/utils/http', () => ({ httpFetch: () => Promise.reject(new Error('测试中不访问网络')) }))

async function mountDetail(providerId: string) {
  const wrapper = mount(ProviderDetail, { props: { providerId } })
  const upload = vi.fn<(id: string, file: Blob, name: string, options?: UploadVoiceOptions) => Promise<{ id: string, name: string }>>(
    async (_id, _file, name) => ({ id: name, name }),
  )
  useProvidersStore().uploadProviderVoice = upload
  // 选择参考音频
  const file = new File(['audio'], 'mine.wav', { type: 'audio/wav' })
  const input = wrapper.get<HTMLInputElement>('input[type="file"]')
  Object.defineProperty(input.element, 'files', { value: [file] })
  await input.trigger('change')
  const submit = () => wrapper.findAll('.action-button').find((button) => button.text() === '上传')!.trigger('click')
  return { wrapper, upload, file, submit }
}

// 替换掉预置 provider 发出请求的方法。store 启动时会重新挂上方法，所以等它完成之后再替换
async function stubProvider(providerId: string, patch: Partial<Provider>): Promise<Provider> {
  mount(defineComponent({
    setup() {
      useProvidersStore()
      return () => null
    },
  }))
  await flushPromises()
  return Object.assign(useProvidersStore().getProviderById(providerId)!, patch)
}

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  // IndexTTS 等直接用 fetch 的服务
  vi.stubGlobal('fetch', () => Promise.reject(new Error('测试中不访问网络')))
})

// 不再监听 localStorage 的变化，免得影响后面的测试
afterEach(() => {
  useProvidersStore().$dispose()
})

describe('上传音色', () => {
  it('CosyVoice 可以填写参考音频里说的话，一起上传，成功后清空', async () => {
    const { wrapper, upload, file, submit } = await mountDetail('cosyvoice')
    const transcript = wrapper.get<HTMLInputElement>('input[placeholder^="参考音频里说的话"]')
    expect(wrapper.find('input[placeholder="音色名称（字母、数字、空格和 . _ -）"]').exists()).toBe(true)
    await transcript.setValue(' 你好呀 ')
    await submit()
    await flushPromises()

    expect(upload).toHaveBeenCalledWith('cosyvoice', file, 'mine', { transcript: '你好呀' })
    expect(wrapper.text()).toContain('已上传音色「mine」')
    expect(transcript.element.value).toBe('')
  })

  it('IndexTTS 没有这一项，与以前一样', async () => {
    const { wrapper, upload, file, submit } = await mountDetail('index-tts')
    expect(wrapper.find('input[placeholder^="参考音频里说的话"]').exists()).toBe(false)
    expect(wrapper.find('input[placeholder="音色名称"]').exists()).toBe(true)
    await submit()
    await flushPromises()
    expect(upload).toHaveBeenCalledWith('index-tts', file, 'mine', undefined)
  })
})

describe('GPT-SoVITS 的音色', () => {
  const VOICES: ProviderVoice[] = [
    { id: 'airi', name: 'airi', deletable: true },
    { id: 'atri', name: '亚托莉', deletable: true },
  ]

  async function mountVoices(handlers: Partial<Pick<Provider, 'switchVoice' | 'importVoice' | 'listVoices'>>) {
    const provider = await stubProvider('gpt-sovits', { voices: VOICES, selectedVoiceId: 'airi', ...handlers })
    const wrapper = mount(ProviderDetail, { props: { providerId: 'gpt-sovits' } })
    await flushPromises()
    const card = (name: string) => wrapper.findAll('.voice-card').find((item) => item.text().includes(name))!
    return { provider, wrapper, card }
  }

  it('点击声线后服务端马上切换，切换期间不能再点', async () => {
    let finish: () => void = () => {}
    const switchVoice = vi.fn<(voiceId: string) => Promise<void>>(() => new Promise((resolve) => { finish = resolve }))
    const { provider, card } = await mountVoices({ switchVoice })

    // 已经选中的不用切换
    await card('airi').trigger('click')
    expect(switchVoice).not.toHaveBeenCalled()

    await card('亚托莉').trigger('click')
    expect(switchVoice).toHaveBeenCalledWith('atri')
    // 切换期间轮到合成的句子就用新的音色
    expect(provider.selectedVoiceId).toBe('atri')
    expect(card('亚托莉').text()).toContain('正在切换…')

    await card('airi').trigger('click')
    expect(switchVoice).toHaveBeenCalledTimes(1)
    expect(provider.selectedVoiceId).toBe('atri')

    finish()
    await flushPromises()
    expect(card('亚托莉').text()).not.toContain('正在切换…')
    expect(provider.selectedVoiceId).toBe('atri')
  })

  it('切换失败时说明原因，选回原来的', async () => {
    const { provider, wrapper, card } = await mountVoices({ switchVoice: () => Promise.reject(new Error('文件不存在: GPT_weights/atri.ckpt')) })
    await card('亚托莉').trigger('click')
    await flushPromises()
    expect(wrapper.get('.message.error').text()).toBe('切换失败：文件不存在: GPT_weights/atri.ckpt')
    expect(provider.selectedVoiceId).toBe('airi')
  })

  it('填写服务端的文件路径导入音色，成功后出现在列表中、表单清空；ID 不符合要求时不发出请求', async () => {
    const importVoice = vi.fn<(voice: ImportVoiceOptions) => Promise<ProviderVoice>>(async ({ id }) => ({ id, name: id }))
    const listVoices = async () => [...VOICES, { id: 'nene', name: 'nene', deletable: true }]
    const { provider, wrapper, card } = await mountVoices({ importVoice, listVoices })
    // 没有上传参考音频的区域
    expect(wrapper.find('input[type="file"]').exists()).toBe(false)

    const button = () => wrapper.findAll<HTMLButtonElement>('.action-button').find((item) => item.text() === '导入')!
    expect(button().element.disabled).toBe(true)
    const fields = { id: '宁宁', gpt: 'GPT_weights/nene.ckpt', sovits: 'SoVITS_weights/nene.pth', 'ref-audio': 'datasets/nene.wav', 'ref-text': 'おはよう' }
    for (const [name, value] of Object.entries(fields)) await wrapper.get(`input[name="voice-${name}"]`).setValue(value)
    await wrapper.get('select[name="voice-ref-lang"]').setValue('all_ja')

    await button().trigger('click')
    expect(wrapper.get('.message.error').text()).toContain('音色 ID 只能包含')
    expect(importVoice).not.toHaveBeenCalled()

    await wrapper.get('input[name="voice-id"]').setValue('nene')
    await button().trigger('click')
    await flushPromises()
    expect(importVoice).toHaveBeenCalledWith({
      id: 'nene', name: '', gpt: 'GPT_weights/nene.ckpt', sovits: 'SoVITS_weights/nene.pth',
      refAudio: 'datasets/nene.wav', refText: 'おはよう', refLang: 'all_ja', textLang: 'auto',
    })
    expect(wrapper.text()).toContain('已导入音色「nene」')
    expect(wrapper.get<HTMLInputElement>('input[name="voice-id"]').element.value).toBe('')
    // 只是导入，不会切换
    expect(card('nene').exists()).toBe(true)
    expect(provider.selectedVoiceId).toBe('airi')
  })

  it('导入失败时说明原因，填写的内容还在', async () => {
    const { wrapper } = await mountVoices({ importVoice: () => Promise.reject(new Error('参考音频须为 3~10 秒，实际 12.00 秒')) })
    for (const name of ['id', 'gpt', 'sovits', 'ref-audio', 'ref-text']) await wrapper.get(`input[name="voice-${name}"]`).setValue('nene')
    await wrapper.findAll('.action-button').find((item) => item.text() === '导入')!.trigger('click')
    await flushPromises()
    expect(wrapper.get('.message.error').text()).toBe('导入失败：参考音频须为 3~10 秒，实际 12.00 秒')
    expect(wrapper.get<HTMLInputElement>('input[name="voice-id"]').element.value).toBe('nene')
  })
})

describe('LoRA', () => {
  const LORAS: ProviderLoras = {
    current: 'AIRI-v1/final_adapter',
    loras: [
      { id: 'none', name: '不使用 LoRA', description: '只用底模' },
      { id: 'AIRI-v1/checkpoint-003500', name: 'AIRI-v1 · 第 3500 步' },
      { id: 'AIRI-v1/final_adapter', name: 'AIRI-v1 · 最终版' },
    ],
  }

  async function mountLoras(handlers: Partial<Pick<Provider, 'listLoras' | 'selectLora'>>) {
    await stubProvider('cosyvoice', handlers)
    const open = async () => {
      const wrapper = mount(ProviderDetail, { props: { providerId: 'cosyvoice' } })
      await flushPromises()
      const card = (name: string) => wrapper.findAll<HTMLButtonElement>('button.lora-card').find((item) => item.text().includes(name))!
      const selected = () => wrapper.findAll('.lora-card.selected').map((item) => item.get('.option-name').text())
      return { wrapper, card, selected }
    }
    return { open, ...await open() }
  }

  it('打开页面时列出全部 LoRA 与正在使用的；点击切换，切换期间不能再点', async () => {
    let finish: (current: string) => void = () => {}
    const selectLora = vi.fn<(loraId: string) => Promise<string>>(() => new Promise((resolve) => { finish = resolve }))
    const listLoras = vi.fn<() => Promise<ProviderLoras>>(async () => structuredClone(LORAS))
    const { open, wrapper, card, selected } = await mountLoras({ listLoras, selectLora })
    expect(wrapper.text()).toContain('当前：AIRI-v1 · 最终版')
    expect(selected()).toEqual(['AIRI-v1 · 最终版'])

    // 正在使用的不用切换
    await card('最终版').trigger('click')
    expect(selectLora).not.toHaveBeenCalled()

    await card('3500').trigger('click')
    expect(selectLora).toHaveBeenCalledWith('AIRI-v1/checkpoint-003500')
    expect(card('3500').text()).toContain('正在切换…')
    expect(card('不使用 LoRA').element.disabled).toBe(true)
    // 还没切换完，正在使用的仍是原来的
    expect(selected()).toEqual(['AIRI-v1 · 最终版'])

    // 离开设置页再回来，仍然显示正在切换（服务端这时报告的还是原来的，不重新查询）
    wrapper.unmount()
    const reopened = await open()
    expect(listLoras).toHaveBeenCalledTimes(1)
    expect(reopened.card('3500').text()).toContain('正在切换…')

    finish('AIRI-v1/checkpoint-003500')
    await flushPromises()
    expect(reopened.selected()).toEqual(['AIRI-v1 · 第 3500 步'])
    expect(reopened.card('不使用 LoRA').element.disabled).toBe(false)
  })

  it('切换失败时说明原因，仍使用原来的', async () => {
    const { wrapper, card, selected } = await mountLoras({
      listLoras: async () => structuredClone(LORAS),
      selectLora: () => Promise.reject(new Error('加载 LoRA none 失败，仍使用 AIRI-v1/final_adapter')),
    })
    await card('不使用 LoRA').trigger('click')
    await flushPromises()
    expect(wrapper.get('.message.error').text()).toBe('切换失败：加载 LoRA none 失败，仍使用 AIRI-v1/final_adapter')
    expect(selected()).toEqual(['AIRI-v1 · 最终版'])
    expect(card('3500').element.disabled).toBe(false)
  })

  it('查询失败时显示原因，点「刷新」重新查询', async () => {
    const listLoras = vi.fn<() => Promise<ProviderLoras>>(async () => structuredClone(LORAS))
    listLoras.mockRejectedValueOnce(new Error('连接失败'))
    const { wrapper, selected } = await mountLoras({ listLoras })
    expect(wrapper.text()).toContain('获取 LoRA 列表失败：连接失败')

    await wrapper.findAll('.action-button').find((button) => button.text() === '刷新')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('获取 LoRA 列表失败')
    expect(selected()).toEqual(['AIRI-v1 · 最终版'])
  })

  it('不支持 LoRA 的 provider 没有这一栏', async () => {
    const wrapper = mount(ProviderDetail, { props: { providerId: 'index-tts' } })
    await flushPromises()
    expect(wrapper.findAll('.panel-title').map((title) => title.text())).not.toContain('LoRA')
    expect(wrapper.find('.lora-card').exists()).toBe(false)
  })
})
