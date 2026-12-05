import type { Provider } from '@/stores/providers'
import { APICallError, experimental_generateSpeech as generateSpeech } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const httpFetch = vi.hoisted(() => vi.fn<(input: string, init?: RequestInit) => Promise<Response>>())
vi.mock('@/utils/http', () => ({ httpFetch }))

import {
  createCosyVoiceSpeechModel,
  deleteCosyVoiceVoice,
  listCosyVoiceLoras,
  listCosyVoiceModels,
  listCosyVoiceVoices,
  selectCosyVoiceLora,
  toProviderLora,
  uploadCosyVoiceVoice,
} from '@/utils/cosyvoice'

function provider(patch: Partial<Provider> = {}): Provider {
  return {
    id: 'cosyvoice', name: 'CosyVoice', category: 'tts', protocol: 'cosyvoice', baseUrl: 'http://127.0.0.1:9880/v1',
    apiKey: '', models: [], selectedModelId: 'cosyvoice3', selectedVoiceId: 'airi', isValid: true,
    validator: async () => true, listModels: async () => [], ...patch,
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
// 一个最小的 WAV 文件
const WAV = Uint8Array.from([...'RIFF'].map((c) => c.charCodeAt(0)).concat([36, 0, 0, 0], [...'WAVEfmt '].map((c) => c.charCodeAt(0)), Array(28).fill(0)))
const wav = () => new Response(WAV, { headers: { 'Content-Type': 'audio/wav' } })
const bodyOf = (call: number) => JSON.parse(httpFetch.mock.calls[call]![1]?.body as string)

beforeEach(() => {
  httpFetch.mockReset()
})

describe('CosyVoice 语音合成', () => {
  it('调用 OpenAI 兼容的接口，返回 WAV；没有填 API Key 时不带鉴权信息', async () => {
    httpFetch.mockResolvedValueOnce(wav())
    const { audio } = await generateSpeech({ model: createCosyVoiceSpeechModel(provider()), text: 'おはよう', voice: 'airi' })

    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/audio/speech')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(bodyOf(0)).toEqual({ model: 'cosyvoice3', input: 'おはよう', voice: 'airi', response_format: 'wav' })
    expect(audio.uint8Array).toEqual(WAV)
    expect(audio.mediaType).toBe('audio/wav')
  })

  it('填了 API Key 时带上；没有选模型、音色时用默认的；语速限制在服务端支持的范围内', async () => {
    httpFetch.mockResolvedValueOnce(wav())
    const model = createCosyVoiceSpeechModel(provider({ apiKey: 'sk-local', baseUrl: 'http://127.0.0.1:9880/v1/', selectedModelId: '' }))
    await generateSpeech({ model, text: '你好', speed: 9, instructions: '用开心的语气说' })

    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/audio/speech')
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer sk-local' })
    expect(bodyOf(0)).toEqual({ model: 'cosyvoice3', input: '你好', response_format: 'wav', speed: 4, instructions: '用开心的语气说' })
  })

  it('出错时说明原因：服务端给出的 detail、参数校验失败、没有 JSON 的 5xx（由 AI SDK 重试）', async () => {
    const speak = () => generateSpeech({ model: createCosyVoiceSpeechModel(provider()), text: '……', maxRetries: 0 }).catch((error) => error)

    httpFetch.mockResolvedValueOnce(json({ detail: '没有可以朗读的文本' }, 400))
    const noText = await speak()
    expect(noText.message).toBe('CosyVoice 接口出错（HTTP 400）：没有可以朗读的文本')
    expect(APICallError.isInstance(noText) && noText.isRetryable).toBe(false)

    httpFetch.mockResolvedValueOnce(json({ detail: [{ type: 'missing', loc: ['body', 'input'], msg: 'Field required' }] }, 422))
    expect((await speak()).message).toBe('CosyVoice 接口出错（HTTP 422）：input：Field required')

    httpFetch.mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }))
    const serverError = await speak()
    expect(serverError.message).toBe('CosyVoice 接口出错（HTTP 500）：Internal Server Error')
    expect(APICallError.isInstance(serverError) && serverError.isRetryable).toBe(true)

    httpFetch.mockResolvedValueOnce(new Response('', { status: 200 }))
    expect((await speak()).message).toContain('CosyVoice 接口没有返回音频')
  })

  it('一句合成完再发下一句，按顺序进行；前一句失败不影响后面的', async () => {
    const pending: ((response: Response) => void)[] = []
    httpFetch.mockImplementation(() => new Promise((resolve) => pending.push(resolve)))
    const model = createCosyVoiceSpeechModel(provider())
    const results = Promise.allSettled(['一', '二', '三'].map((text) => generateSpeech({ model, text, maxRetries: 0 })))

    await vi.waitFor(() => expect(pending).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(pending).toHaveLength(1)
    pending[0]!(json({ detail: '出错了' }, 400))
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    pending[1]!(wav())
    await vi.waitFor(() => expect(pending).toHaveLength(3))
    pending[2]!(wav())

    expect((await results).map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
    expect([0, 1, 2].map((call) => bodyOf(call).input)).toEqual(['一', '二', '三'])
  })

  it('打断后，还没发出的句子不再发给服务端，新的一轮马上就能合成', async () => {
    // 与真实的请求一样：取消时立即失败
    httpFetch.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('Request cancelled')))
    }))
    const model = createCosyVoiceSpeechModel(provider())
    const controller = new AbortController()
    const results = Promise.allSettled(['一', '二', '三'].map((text) => generateSpeech({ model, text, abortSignal: controller.signal })))
    await vi.waitFor(() => expect(httpFetch).toHaveBeenCalledTimes(1))

    controller.abort()
    httpFetch.mockResolvedValueOnce(wav())
    await generateSpeech({ model, text: '新的一轮' })

    expect((await results).map(({ status }) => status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(httpFetch.mock.calls.map((_, call) => bodyOf(call).input)).toEqual(['一', '新的一轮'])
  })
})

describe('CosyVoice 模型与音色', () => {
  it('查询模型；服务不可用时抛出错误', async () => {
    httpFetch.mockResolvedValueOnce(json({ object: 'list', data: [{ id: 'cosyvoice3', object: 'model' }] }))
    expect(await listCosyVoiceModels(provider())).toEqual([{ id: 'cosyvoice3', name: 'cosyvoice3' }])
    expect(httpFetch.mock.calls[0]![0]).toBe('http://127.0.0.1:9880/v1/models')

    httpFetch.mockResolvedValueOnce(json({ detail: 'Not Found' }, 404))
    await expect(listCosyVoiceModels(provider())).rejects.toThrow('Not Found')
  })

  it('默认音色排在最前面、不能删除；其他音色可以删除，附上参考音频里说的话', async () => {
    httpFetch.mockResolvedValueOnce(json({
      default: 'airi',
      voices: [
        { id: 'aaa', name: 'aaa', transcript: '', language: 'Auto' },
        { id: 'airi', name: 'airi', transcript: 'とにかく、何か対策を考えないとね。', language: 'ja' },
        { id: 'my voice', name: 'my voice', transcript: ' 你好呀 ', language: 'Auto' },
        { name: '坏数据' },
      ],
    }))
    expect(await listCosyVoiceVoices(provider())).toEqual([
      { id: 'airi', name: 'airi', description: '默认音色 · とにかく、何か対策を考えないとね。' },
      { id: 'aaa', name: 'aaa', deletable: true },
      { id: 'my voice', name: 'my voice', description: '你好呀', deletable: true },
    ])
  })

  it('同一个端口上运行的是 GPT-SoVITS 时：不算可用，也不要它的音色（否则选中的音色会被换掉）', async () => {
    httpFetch.mockResolvedValueOnce(json({ object: 'list', data: [{ id: 'GPT-Sovits', object: 'model', owned_by: 'gpt-sovits' }] }))
    await expect(listCosyVoiceModels(provider())).rejects.toThrow('运行的是 GPT-SoVITS')

    httpFetch.mockResolvedValueOnce(json({ voices: [{ id: 'airi', name: 'airi', gpt: 'a.ckpt', sovits: 'a.pth', current: true }] }))
    expect(await listCosyVoiceVoices(provider())).toEqual([])
  })

  it('上传音色：字段名与服务端一致，附上参考音频里说的话；重名等错误带着服务端给出的原因', async () => {
    httpFetch.mockResolvedValueOnce(json({ id: 'mine', name: 'mine', transcript: '你好呀', seconds: 3.2 }, 201))
    const file = new File([WAV], '参考.wav', { type: 'audio/wav' })
    expect(await uploadCosyVoiceVoice(provider(), file, 'mine', { transcript: ' 你好呀 ' })).toEqual({ id: 'mine', name: 'mine' })

    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/audio/voices')
    expect(init?.method).toBe('POST')
    // 表单的 Content-Type（带 boundary）由 fetch 填写
    expect(init?.headers).toEqual({})
    const form = init?.body as FormData
    expect((form.get('audio') as File).name).toBe('参考.wav')
    expect(form.get('name')).toBe('mine')
    expect(form.get('transcript')).toBe('你好呀')
    expect(form.get('overwrite')).toBe('false')

    httpFetch.mockResolvedValueOnce(json({ detail: '音色 mine 已存在，要覆盖请设置 overwrite=true' }, 409))
    await expect(uploadCosyVoiceVoice(provider(), file, 'mine')).rejects.toThrow('音色 mine 已存在')
  })

  it('删除音色：名字中的空格等字符会转义；失败时带着原因', async () => {
    httpFetch.mockResolvedValueOnce(json({ id: 'my voice', deleted: true }))
    await deleteCosyVoiceVoice(provider(), 'my voice')
    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/audio/voices/my%20voice')
    expect(init?.method).toBe('DELETE')

    httpFetch.mockResolvedValueOnce(json({ detail: '默认音色不能删除' }, 400))
    await expect(deleteCosyVoiceVoice(provider(), 'airi')).rejects.toThrow('默认音色不能删除')
  })
})

describe('CosyVoice LoRA', () => {
  it('路径换成容易看懂的名字，认不出来的原样显示', () => {
    expect(toProviderLora('none')).toEqual({ id: 'none', name: '不使用 LoRA', description: '只用底模' })
    expect(toProviderLora('AIRI-v1/checkpoint-003500')).toEqual({ id: 'AIRI-v1/checkpoint-003500', name: 'AIRI-v1 · 第 3500 步' })
    expect(toProviderLora('AIRI-v1/final_adapter')).toEqual({ id: 'AIRI-v1/final_adapter', name: 'AIRI-v1 · 最终版' })
    expect(toProviderLora('group/AIRI-v2/checkpoint-000500').name).toBe('group/AIRI-v2 · 第 500 步')
    expect(toProviderLora('AIRI-v1/best').name).toBe('AIRI-v1/best')
    expect(toProviderLora('final_adapter').name).toBe('final_adapter')
  })

  it('查询全部 LoRA 与正在使用的；服务端没有这个接口时说明原因', async () => {
    httpFetch.mockResolvedValueOnce(json({ current: 'AIRI-v1/final_adapter', loras: ['none', 'AIRI-v1/final_adapter'] }))
    expect(await listCosyVoiceLoras(provider())).toEqual({
      current: 'AIRI-v1/final_adapter',
      loras: [
        { id: 'none', name: '不使用 LoRA', description: '只用底模' },
        { id: 'AIRI-v1/final_adapter', name: 'AIRI-v1 · 最终版' },
      ],
    })
    expect(httpFetch.mock.calls[0]![0]).toBe('http://127.0.0.1:9880/v1/loras')

    httpFetch.mockResolvedValueOnce(json({ detail: 'Not Found' }, 404))
    await expect(listCosyVoiceLoras(provider())).rejects.toThrow('服务端没有提供 LoRA 接口')
    httpFetch.mockRejectedValueOnce(new Error('连接失败'))
    await expect(listCosyVoiceLoras(provider())).rejects.toThrow('连接失败')
  })

  it('切换 LoRA；失败时带着服务端给出的原因', async () => {
    httpFetch.mockResolvedValueOnce(json({ current: 'none' }))
    expect(await selectCosyVoiceLora(provider(), 'none')).toBe('none')
    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/loras/select')
    expect(init?.method).toBe('POST')
    expect(bodyOf(0)).toEqual({ lora: 'none' })

    httpFetch.mockResolvedValueOnce(json({ detail: '加载 LoRA AIRI-v1/bad 失败，仍使用 none：维度不匹配' }, 500))
    await expect(selectCosyVoiceLora(provider(), 'AIRI-v1/bad')).rejects.toThrow('仍使用 none：维度不匹配')
  })

  it('还有句子在排队合成时也能马上切换，不用等它们合成完', async () => {
    const pending: ((response: Response) => void)[] = []
    httpFetch.mockImplementation((url) => url.endsWith('/loras/select')
      ? Promise.resolve(json({ current: 'none' }))
      : new Promise((resolve) => pending.push(resolve)))
    const model = createCosyVoiceSpeechModel(provider())
    const results = Promise.all(['一', '二'].map((text) => generateSpeech({ model, text })))
    await vi.waitFor(() => expect(pending).toHaveLength(1))

    expect(await selectCosyVoiceLora(provider(), 'none')).toBe('none')
    pending[0]!(wav())
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    pending[1]!(wav())
    expect(await results).toHaveLength(2)
  })
})
