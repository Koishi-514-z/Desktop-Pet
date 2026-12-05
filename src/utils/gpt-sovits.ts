import type { SpeechModel } from 'ai'
import type { ImportVoiceOptions, Provider, ProviderModel, ProviderVoice } from '@/stores/providers'
import { APICallError } from 'ai'
import { httpFetch } from '@/utils/http'
import { clamp } from '@/utils/math'
import { createSerialRunner } from '@/utils/serial'

/**
 * 本地部署的 GPT-SoVITS（deploy_api.py）：语音合成，音色的查询、切换、导入、移除。
 *
 * 语音合成与 OpenAI 兼容，其余与另外两个本地服务（IndexTTS、CosyVoice）不同：
 * - 只有一个模型。音色 = 一对 GPT + SoVITS 权重 + 一段参考音频，显存中只保留一个，换音色时服务端要重新加载权重；
 * - 导入音色不上传文件，填的是服务端项目内的文件路径；
 * - 切换、导入、移除与合成都在同一个线程上逐个执行；
 * - 服务端没有开启跨域，网页直接访问会被拦下，因此请求通过 Rust 端发出（httpFetch）；
 * - 出错时返回 OpenAI 形式的 { error: { message } }。
 */

type SpeechModelV3 = Extract<SpeechModel, { specificationVersion: 'v3' }>
type Connection = Pick<Provider, 'baseUrl' | 'apiKey'>

export const DEFAULT_GPT_SOVITS_MODEL = 'GPT-Sovits'

// 服务端支持的语言。只写一种语言的，所有文字都当成这种语言念；「混合」会识别出其中夹杂的英文
export const GPT_SOVITS_LANGUAGES: { value: string, label: string }[] = [
  { value: 'auto', label: '自动识别' },
  { value: 'auto_yue', label: '自动识别（粤语）' },
  { value: 'all_zh', label: '中文' },
  { value: 'zh', label: '中英混合' },
  { value: 'all_ja', label: '日语' },
  { value: 'ja', label: '日英混合' },
  { value: 'en', label: '英语' },
  { value: 'all_yue', label: '粤语' },
  { value: 'yue', label: '粤英混合' },
  { value: 'all_ko', label: '韩语' },
  { value: 'ko', label: '韩英混合' },
]

// 从出错的响应中取出说明：{ error: { message } }
function errorMessage(responseBody: string): string {
  try {
    const { error } = JSON.parse(responseBody) as { error?: { message?: unknown } }
    if (typeof error?.message === 'string') return error.message
  }
  catch {
    // 不是 JSON，直接用原文
  }
  return responseBody.slice(0, 200)
}

/** 发出请求，出错时抛出 APICallError（合成时的 5xx 会由 AI SDK 自动重试） */
async function gptSovitsFetch(provider: Connection, path: string, init: RequestInit = {}, requestBodyValues?: unknown): Promise<Response> {
  const url = provider.baseUrl.replace(/\/+$/, '') + path
  const response = await httpFetch(url, {
    ...init,
    headers: {
      // 只在本机访问时不需要鉴权，没有填 API Key 时不携带
      ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  })
  if (response.ok) return response

  const responseBody = await response.text().catch(() => '')
  throw new APICallError({
    message: `GPT-SoVITS 接口出错（HTTP ${response.status}）：${errorMessage(responseBody) || response.statusText}`,
    url,
    requestBodyValues,
    statusCode: response.status,
    responseBody,
  })
}

// 已经交给服务端的句子取消不了。合成完一句再发下一句（不会更慢），打断时还没发出的就不再发了，下一轮不用等它们
const runSerially = createSerialRunner()

/** GPT-SoVITS 语音合成，返回 WAV 音频（采样率由音色的 SoVITS 版本决定） */
export function createGptSovitsSpeechModel(provider: Provider): SpeechModelV3 {
  const modelId = provider.selectedModelId || DEFAULT_GPT_SOVITS_MODEL
  return {
    specificationVersion: 'v3',
    provider: 'gpt-sovits',
    modelId,
    async doGenerate({ text, voice, speed, abortSignal }) {
      const audio = await runSerially(async () => {
        // 以轮到这一句时选中的音色为准：排队期间换了音色，还用原来的会让服务端切换回去，之后再切换过来
        const voiceId = provider.selectedVoiceId || voice
        const body = {
          model: modelId,
          input: text,
          // 没有选音色时不传，由服务端使用当前音色
          ...(voiceId ? { voice: voiceId } : {}),
          // 服务在本机，不需要压缩；WAV 也不依赖服务端的 ffmpeg
          response_format: 'wav',
          ...(speed !== undefined ? { speed: clamp(speed, 0.25, 4) } : {}),
        }
        const response = await gptSovitsFetch(provider, '/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: abortSignal,
        }, body)
        return new Uint8Array(await response.arrayBuffer())
      }, abortSignal)
      if (audio.length === 0) throw new Error('GPT-SoVITS 接口没有返回音频')
      return { audio, warnings: [], response: { timestamp: new Date(), modelId } }
    },
  }
}

// 与本地的 CosyVoice 默认用同一个端口，哪个启动了就连到哪个，所以要认出对面是不是 GPT-SoVITS

/** /models 返回的模型是不是 GPT-SoVITS 的 */
export function isGptSovitsModel(model: { owned_by?: string }): boolean {
  return model.owned_by === 'gpt-sovits'
}

/** /audio/voices 返回的音色是不是 GPT-SoVITS 的 */
export function isGptSovitsVoice(voice: object): boolean {
  return 'sovits' in voice
}

/** 查询模型列表，也用来检查服务是否可用（不可用、或者对面是别的服务时抛出错误） */
export async function listGptSovitsModels(provider: Connection): Promise<ProviderModel[]> {
  const response = await gptSovitsFetch(provider, '/models')
  const { data } = await response.json() as { data?: { id: string, owned_by?: string }[] }
  const models = (data ?? []).filter(isGptSovitsModel)
  if (models.length === 0) throw new Error(`${provider.baseUrl} 上运行的不是 GPT-SoVITS`)
  return models.map(({ id }) => ({ id, name: id }))
}

interface VoiceResponse {
  id: string
  name?: string
  ref_text?: string
  text_lang?: string
  // 是否是显存中的音色
  current?: boolean
}

function toProviderVoice({ id, name, ref_text, text_lang }: VoiceResponse): ProviderVoice {
  const language = GPT_SOVITS_LANGUAGES.find(({ value }) => value === text_lang)?.label ?? text_lang ?? ''
  const description = [language, ref_text?.trim() ?? ''].filter(Boolean).join(' · ')
  // 当前音色不能移除，但哪个是当前的随时会变（合成、切换时），所以不在这里区分，由服务端说明原因
  return { id, name: name || id, ...(description ? { description } : {}), deletable: true }
}

/** 查询音色：服务端的当前音色在前（没有选过音色时默认选中它，不会引起切换） */
export async function listGptSovitsVoices(provider: Connection): Promise<ProviderVoice[]> {
  const response = await gptSovitsFetch(provider, '/audio/voices')
  const { voices = [] } = await response.json() as { voices?: VoiceResponse[] }
  return voices
    .filter((voice) => !!voice.id && isGptSovitsVoice(voice))
    .sort((a, b) => Number(b.current ?? false) - Number(a.current ?? false))
    .map(toProviderVoice)
}

function voicePath(voiceId: string): string {
  return `/audio/voices/${encodeURIComponent(voiceId)}`
}

/** 切换音色：服务端要重新加载权重，需要一些时间；失败时服务端恢复原来的音色，抛出带着原因的错误 */
export async function switchGptSovitsVoice(provider: Connection, voiceId: string): Promise<void> {
  // 不经过上面的合成队列：桌宠正在说一段很长的话时，也能在服务端合成完当前这句之后马上切换
  await gptSovitsFetch(provider, `${voicePath(voiceId)}/switch`, { method: 'POST' })
}

// Windows 的「复制文件地址」会带上引号
function toPath(path: string): string {
  return path.trim().replace(/^"(.*)"$/, '$1')
}

/** 导入音色（只登记，不切换）：权重与参考音频是服务端项目内的文件 */
export async function importGptSovitsVoice(provider: Connection, voice: ImportVoiceOptions): Promise<ProviderVoice> {
  const name = voice.name?.trim()
  const response = await gptSovitsFetch(provider, '/audio/voices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: voice.id.trim(),
      ...(name ? { name } : {}),
      gpt: toPath(voice.gpt),
      sovits: toPath(voice.sovits),
      ref_audio: toPath(voice.refAudio),
      ref_text: voice.refText.trim(),
      ref_lang: voice.refLang,
      text_lang: voice.textLang,
    }),
  })
  return toProviderVoice(await response.json() as VoiceResponse)
}

/** 移除音色的登记（不删除权重和音频文件）；当前音色不能移除 */
export async function deleteGptSovitsVoice(provider: Connection, voiceId: string): Promise<void> {
  await gptSovitsFetch(provider, voicePath(voiceId), { method: 'DELETE' })
}
