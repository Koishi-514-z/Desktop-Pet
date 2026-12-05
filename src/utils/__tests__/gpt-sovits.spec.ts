import type { Provider } from '@/stores/providers'
import { APICallError, experimental_generateSpeech as generateSpeech } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const httpFetch = vi.hoisted(() => vi.fn<(input: string, init?: RequestInit) => Promise<Response>>())
vi.mock('@/utils/http', () => ({ httpFetch }))

import {
  createGptSovitsSpeechModel,
  deleteGptSovitsVoice,
  importGptSovitsVoice,
  listGptSovitsModels,
  listGptSovitsVoices,
  switchGptSovitsVoice,
} from '@/utils/gpt-sovits'

function provider(patch: Partial<Provider> = {}): Provider {
  return {
    id: 'gpt-sovits', name: 'GPT-SoVITS', category: 'tts', protocol: 'gpt-sovits', baseUrl: 'http://127.0.0.1:9880/v1',
    apiKey: '', models: [], selectedModelId: 'GPT-Sovits', selectedVoiceId: 'airi', isValid: true,
    validator: async () => true, listModels: async () => [], ...patch,
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const failure = (status: number, message: string, code: string | null = null) =>
  json({ error: { message, type: status < 500 ? 'invalid_request_error' : 'server_error', param: null, code } }, status)
// 一个最小的 WAV 文件
const WAV = Uint8Array.from([...'RIFF'].map((c) => c.charCodeAt(0)).concat([36, 0, 0, 0], [...'WAVEfmt '].map((c) => c.charCodeAt(0)), Array(28).fill(0)))
const wav = () => new Response(WAV, { headers: { 'Content-Type': 'audio/wav' } })
const bodyOf = (call: number) => JSON.parse(httpFetch.mock.calls[call]![1]?.body as string)

// 服务端返回的音色
const voice = (id: string, patch: Record<string, unknown> = {}) => ({
  id, name: id, gpt: `GPT_weights/${id}.ckpt`, sovits: `SoVITS_weights/${id}.pth`, ref_audio: `datasets/${id}.wav`,
  ref_text: 'おはよう', ref_lang: 'all_ja', text_lang: 'all_ja', current: false, ...patch,
})

beforeEach(() => {
  httpFetch.mockReset()
})

describe('GPT-SoVITS 语音合成', () => {
  it('调用 OpenAI 兼容的接口，返回 WAV；没有填 API Key 时不带鉴权信息', async () => {
    httpFetch.mockResolvedValueOnce(wav())
    const { audio } = await generateSpeech({ model: createGptSovitsSpeechModel(provider()), text: 'おはよう', voice: 'airi' })

    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/audio/speech')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(bodyOf(0)).toEqual({ model: 'GPT-Sovits', input: 'おはよう', voice: 'airi', response_format: 'wav' })
    expect(audio.uint8Array).toEqual(WAV)
    expect(audio.mediaType).toBe('audio/wav')
  })

  it('填了 API Key 时带上；没有选模型、音色时用默认的；语速限制在服务端支持的范围内', async () => {
    httpFetch.mockResolvedValueOnce(wav())
    const model = createGptSovitsSpeechModel(provider({
      apiKey: 'local-key', baseUrl: 'http://127.0.0.1:9880/v1/', selectedModelId: '', selectedVoiceId: '',
    }))
    await generateSpeech({ model, text: '你好', speed: 9 })

    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/audio/speech')
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer local-key' })
    expect(bodyOf(0)).toEqual({ model: 'GPT-Sovits', input: '你好', response_format: 'wav', speed: 4 })
  })

  it('出错时说明服务端给出的原因；没有 JSON 时用原文', async () => {
    const speak = () => generateSpeech({ model: createGptSovitsSpeechModel(provider()), text: '……', maxRetries: 0 }).catch((error) => error)

    httpFetch.mockResolvedValueOnce(failure(400, '文本中没有可合成的内容'))
    const noText = await speak()
    expect(noText.message).toBe('GPT-SoVITS 接口出错（HTTP 400）：文本中没有可合成的内容')
    expect(APICallError.isInstance(noText) && noText.isRetryable).toBe(false)

    httpFetch.mockResolvedValueOnce(failure(401, 'API key 缺失或错误', 'invalid_api_key'))
    expect((await speak()).message).toBe('GPT-SoVITS 接口出错（HTTP 401）：API key 缺失或错误')

    httpFetch.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
    expect((await speak()).message).toBe('GPT-SoVITS 接口出错（HTTP 502）：Bad Gateway')

    httpFetch.mockResolvedValueOnce(new Response('', { status: 200 }))
    expect((await speak()).message).toContain('GPT-SoVITS 接口没有返回音频')
  })

  it('一句合成完再发下一句；排队期间换了音色，还没发出的句子用新的音色', async () => {
    const pending: ((response: Response) => void)[] = []
    httpFetch.mockImplementation(() => new Promise((resolve) => pending.push(resolve)))
    const current = provider()
    const model = createGptSovitsSpeechModel(current)
    const results = Promise.allSettled(['一', '二', '三'].map((text) => generateSpeech({ model, text, voice: 'airi', maxRetries: 0 })))

    await vi.waitFor(() => expect(pending).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(pending).toHaveLength(1)

    current.selectedVoiceId = 'atri'
    pending[0]!(failure(400, '出错了'))
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    pending[1]!(wav())
    await vi.waitFor(() => expect(pending).toHaveLength(3))
    pending[2]!(wav())

    expect((await results).map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
    expect([0, 1, 2].map((call) => [bodyOf(call).input, bodyOf(call).voice])).toEqual([['一', 'airi'], ['二', 'atri'], ['三', 'atri']])
  })

  it('打断后，还没发出的句子不再发给服务端，新的一轮马上就能合成', async () => {
    httpFetch.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('Request cancelled')))
    }))
    const model = createGptSovitsSpeechModel(provider())
    const controller = new AbortController()
    const results = Promise.allSettled(['一', '二'].map((text) => generateSpeech({ model, text, abortSignal: controller.signal })))
    await vi.waitFor(() => expect(httpFetch).toHaveBeenCalledTimes(1))

    controller.abort()
    httpFetch.mockResolvedValueOnce(wav())
    await generateSpeech({ model, text: '新的一轮' })

    expect((await results).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    expect(httpFetch.mock.calls.map((_, call) => bodyOf(call).input)).toEqual(['一', '新的一轮'])
  })
})

describe('GPT-SoVITS 模型与音色', () => {
  it('查询模型；同一个端口上是别的服务时不算可用', async () => {
    httpFetch.mockResolvedValueOnce(json({ object: 'list', data: [{ id: 'GPT-Sovits', object: 'model', created: 1, owned_by: 'gpt-sovits' }] }))
    expect(await listGptSovitsModels(provider())).toEqual([{ id: 'GPT-Sovits', name: 'GPT-Sovits' }])
    expect(httpFetch.mock.calls[0]![0]).toBe('http://127.0.0.1:9880/v1/models')

    // CosyVoice
    httpFetch.mockResolvedValueOnce(json({ object: 'list', data: [{ id: 'cosyvoice3', object: 'model', created: 0, owned_by: 'local' }] }))
    await expect(listGptSovitsModels(provider())).rejects.toThrow('运行的不是 GPT-SoVITS')
  })

  it('服务端的当前音色排在最前面；附上合成的语言与参考音频里说的话；别的服务的音色不要', async () => {
    httpFetch.mockResolvedValueOnce(json({
      voices: [
        voice('atri', { name: '亚托莉', text_lang: 'auto', ref_text: ' よろしく ' }),
        voice('airi', { current: true }),
        { id: 'cosy', name: 'cosy', transcript: '你好' },
      ],
    }))
    expect(await listGptSovitsVoices(provider())).toEqual([
      { id: 'airi', name: 'airi', description: '日语 · おはよう', deletable: true },
      { id: 'atri', name: '亚托莉', description: '自动识别 · よろしく', deletable: true },
    ])
    expect(httpFetch.mock.calls[0]![0]).toBe('http://127.0.0.1:9880/v1/audio/voices')
  })

  it('切换音色；失败时带着服务端给出的原因', async () => {
    httpFetch.mockResolvedValueOnce(json(voice('atri', { current: true })))
    await switchGptSovitsVoice(provider(), 'atri')
    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/audio/voices/atri/switch')
    expect(init?.method).toBe('POST')

    httpFetch.mockResolvedValueOnce(failure(500, '音色 atri 加载失败: OutOfMemoryError'))
    await expect(switchGptSovitsVoice(provider(), 'atri')).rejects.toThrow('音色 atri 加载失败')
  })

  it('还有句子在排队合成时也能马上切换，不用等它们合成完', async () => {
    const pending: ((response: Response) => void)[] = []
    httpFetch.mockImplementation((url) => url.endsWith('/switch')
      ? Promise.resolve(json(voice('atri', { current: true })))
      : new Promise((resolve) => pending.push(resolve)))
    const model = createGptSovitsSpeechModel(provider())
    const results = Promise.all(['一', '二'].map((text) => generateSpeech({ model, text })))
    await vi.waitFor(() => expect(pending).toHaveLength(1))

    await switchGptSovitsVoice(provider(), 'atri')
    pending[0]!(wav())
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    pending[1]!(wav())
    expect(await results).toHaveLength(2)
  })

  it('导入音色：字段名与服务端一致，去掉路径两边的引号，没有填名称时不传', async () => {
    const options = {
      id: ' atri ', name: ' ', gpt: '"D:\\AI\\GPT-SoVITS\\GPT_weights\\atri.ckpt"', sovits: 'SoVITS_weights/atri.pth',
      refAudio: ' datasets/atri.wav ', refText: ' おはよう ', refLang: 'all_ja', textLang: 'auto',
    }
    httpFetch.mockResolvedValueOnce(json(voice('atri'), 201))
    expect(await importGptSovitsVoice(provider(), options)).toMatchObject({ id: 'atri', name: 'atri' })

    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/audio/voices')
    expect(init?.method).toBe('POST')
    expect(bodyOf(0)).toEqual({
      id: 'atri', gpt: 'D:\\AI\\GPT-SoVITS\\GPT_weights\\atri.ckpt', sovits: 'SoVITS_weights/atri.pth',
      ref_audio: 'datasets/atri.wav', ref_text: 'おはよう', ref_lang: 'all_ja', text_lang: 'auto',
    })

    httpFetch.mockResolvedValueOnce(failure(409, '音色已存在: atri'))
    await expect(importGptSovitsVoice(provider(), { ...options, name: '亚托莉' })).rejects.toThrow('音色已存在: atri')
    expect(bodyOf(1).name).toBe('亚托莉')
  })

  it('移除音色；当前音色不能移除，带着原因', async () => {
    httpFetch.mockResolvedValueOnce(json({ id: 'atri', object: 'voice', deleted: true }))
    await deleteGptSovitsVoice(provider(), 'atri')
    const [url, init] = httpFetch.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9880/v1/audio/voices/atri')
    expect(init?.method).toBe('DELETE')

    httpFetch.mockResolvedValueOnce(failure(409, '音色 airi 正在使用，请先切换到其他音色', 'voice_in_use'))
    await expect(deleteGptSovitsVoice(provider(), 'airi')).rejects.toThrow('正在使用，请先切换到其他音色')
  })
})
