import type { ImportVoiceOptions, Provider, ProviderVoice, UploadVoiceOptions } from '@/stores/providers'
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
  it('IndexTTS 选择参考音频后以文件名作为音色名上传，成功后清空', async () => {
    const { wrapper, upload, file, submit } = await mountDetail('index-tts')
    const name = wrapper.get<HTMLInputElement>('input[placeholder="音色名称"]')
    expect(name.element.value).toBe('mine')
    await submit()
    await flushPromises()

    expect(upload).toHaveBeenCalledWith('index-tts', file, 'mine')
    expect(wrapper.text()).toContain('已上传音色「mine」')
    expect(name.element.value).toBe('')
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
