import type { SpeechModel } from 'ai'
import type { Provider, ProviderLora, ProviderLoras, ProviderModel, ProviderVoice } from '@/stores/providers'
import { APICallError } from 'ai'
import { isGptSovitsModel, isGptSovitsVoice } from '@/utils/gpt-sovits'
import { httpFetch } from '@/utils/http'
import { clamp } from '@/utils/math'
import { createSerialRunner } from '@/utils/serial'

/**
 * 本地部署的 CosyVoice3：语音合成、音色管理、查看与切换 LoRA。
 *
 * 接口与 IndexTTS 的服务相近：OpenAI 兼容的 /audio/speech、/models，加上音色的查询、上传、删除（/audio/voices）。不同的是：
 * - 服务端没有开启跨域，网页直接访问会被拦下，因此请求通过 Rust 端发出（httpFetch）；
 * - 上传音色时，音频的字段名是 audio，可以附上参考音频里说的话（transcript），合成时更像；
 * - 模型不能并发调用，服务端把所有合成、LoRA 的切换排成一队逐个执行；
 * - 出错时返回 FastAPI 的 { detail } 形式的 JSON。
 */

type SpeechModelV3 = Extract<SpeechModel, { specificationVersion: 'v3' }>
type Connection = Pick<Provider, 'baseUrl' | 'apiKey'>

export const DEFAULT_COSYVOICE_MODEL = 'cosyvoice3'

// 从出错的响应中取出说明：{ detail: '...' } 或 { detail: [{ loc, msg }] }（参数不符合要求）
function errorDetail(responseBody: string): string {
  try {
    const { detail } = JSON.parse(responseBody) as { detail?: unknown }
    if (typeof detail === 'string') return detail
    if (Array.isArray(detail)) {
      return detail.map(({ loc, msg }: { loc?: unknown[], msg?: string }) => `${loc?.at(-1) ?? ''}：${msg ?? ''}`).join('；')
    }
  }
  catch {
    // 不是 JSON（如 500 Internal Server Error），直接用原文
  }
  return responseBody.slice(0, 200)
}

/** 发出请求，出错时抛出 APICallError（5xx 会由 AI SDK 自动重试） */
async function cosyVoiceFetch(provider: Connection, path: string, init: RequestInit = {}, requestBodyValues?: unknown): Promise<Response> {
  const url = provider.baseUrl.replace(/\/+$/, '') + path
  const response = await httpFetch(url, {
    ...init,
    headers: {
      // 本地服务通常不需要鉴权，没有填 API Key 时不携带
      ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  })
  if (response.ok) return response

  const responseBody = await response.text().catch(() => '')
  throw new APICallError({
    message: `CosyVoice 接口出错（HTTP ${response.status}）：${errorDetail(responseBody) || response.statusText}`,
    url,
    requestBodyValues,
    statusCode: response.status,
    responseBody,
  })
}

// 服务端一次只合成一句，已经交给它的取消不了。长回复会一次切出好几句，要是全部发过去，打断后它仍会把剩下的都合成完，
// 下一轮要等很久才能开口。所以在这里排队，合成完一句再发下一句（不会更慢），打断时还没发出的就不再发了
const runSerially = createSerialRunner()

/** CosyVoice 语音合成，返回 WAV 音频（24 kHz 单声道） */
export function createCosyVoiceSpeechModel(provider: Provider): SpeechModelV3 {
  const modelId = provider.selectedModelId || DEFAULT_COSYVOICE_MODEL
  return {
    specificationVersion: 'v3',
    provider: 'cosyvoice',
    modelId,
    async doGenerate({ text, voice, speed, instructions, abortSignal }) {
      const body = {
        model: modelId,
        input: text,
        // 没有选音色时不传，由服务端使用启动时指定的默认音色
        ...(voice ? { voice } : {}),
        // 服务在本机，不需要压缩：用 WAV 省去编码，也没有 MP3 首尾的空白
        response_format: 'wav',
        ...(speed !== undefined ? { speed: clamp(speed, 0.25, 4) } : {}),
        ...(instructions ? { instructions } : {}),
      }
      const audio = await runSerially(async () => {
        const response = await cosyVoiceFetch(provider, '/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: abortSignal,
        }, body)
        return new Uint8Array(await response.arrayBuffer())
      }, abortSignal)
      if (audio.length === 0) throw new Error('CosyVoice 接口没有返回音频')
      return { audio, warnings: [], response: { timestamp: new Date(), modelId } }
    },
  }
}

/** 查询模型列表，也用来检查服务是否可用（不可用时抛出错误） */
export async function listCosyVoiceModels(provider: Connection): Promise<ProviderModel[]> {
  const response = await cosyVoiceFetch(provider, '/models')
  const { data } = await response.json() as { data?: { id: string, owned_by?: string }[] }
  // 默认端口与 GPT-SoVITS 相同：对面是 GPT-SoVITS 时不能当成可用的 CosyVoice
  if (data?.some(isGptSovitsModel)) throw new Error(`${provider.baseUrl} 上运行的是 GPT-SoVITS，不是 CosyVoice`)
  return (data ?? []).map(({ id }) => ({ id, name: id }))
}

interface VoicesResponse {
  // 服务端启动时指定的默认音色
  default?: string
  voices?: { id?: string, name?: string, transcript?: string | null }[]
}

/** 查询音色：默认音色在前（不能删除），之后是其他音色 */
export async function listCosyVoiceVoices(provider: Connection): Promise<ProviderVoice[]> {
  const response = await cosyVoiceFetch(provider, '/audio/voices')
  const { default: defaultVoice, voices = [] } = await response.json() as VoicesResponse
  const toVoice = ({ id, name, transcript }: { id: string, name?: string, transcript?: string | null }): ProviderVoice => {
    const isDefault = id === defaultVoice
    const description = [isDefault ? '默认音色' : '', transcript?.trim() ?? ''].filter(Boolean).join(' · ')
    return {
      id,
      name: name || id,
      ...(description ? { description } : {}),
      ...(isDefault ? {} : { deletable: true }),
    }
  }
  return voices
    // 对面是 GPT-SoVITS 时不要它的音色，否则选中的音色会被换掉
    .filter((voice) => !isGptSovitsVoice(voice))
    .flatMap((voice) => (voice.id ? [toVoice({ ...voice, id: voice.id })] : []))
    .sort((a, b) => Number(b.id === defaultVoice) - Number(a.id === defaultVoice))
}

/** 上传参考音频创建音色；transcript 为参考音频里说的话 */
export async function uploadCosyVoiceVoice(
  provider: Connection,
  file: Blob,
  name: string,
  options: { overwrite?: boolean, transcript?: string } = {},
): Promise<ProviderVoice> {
  const body = new FormData()
  body.append('name', name)
  body.append('audio', file, file instanceof File ? file.name : `${name}.wav`)
  body.append('transcript', options.transcript?.trim() ?? '')
  body.append('overwrite', String(options.overwrite ?? false))

  const response = await cosyVoiceFetch(provider, '/audio/voices', { method: 'POST', body })
  const voice = await response.json() as { id: string, name: string }
  return { id: voice.id, name: voice.name }
}

// 只用底模、不使用 LoRA
export const COSYVOICE_NO_LORA = 'none'

/** LoRA 的 id 是训练输出目录下的相对路径，如 AIRI-v1/checkpoint-003500、AIRI-v1/final_adapter：换成容易看懂的名字 */
export function toProviderLora(id: string): ProviderLora {
  if (id === COSYVOICE_NO_LORA) return { id, name: '不使用 LoRA', description: '只用底模' }
  const index = id.lastIndexOf('/')
  const training = id.slice(0, Math.max(index, 0))
  const folder = id.slice(index + 1)
  const step = folder.match(/^checkpoint-(\d+)$/)
  const label = step ? `第 ${Number(step[1])} 步` : folder === 'final_adapter' ? '最终版' : ''
  return { id, name: training && label ? `${training} · ${label}` : id }
}

/** 查询服务端的全部 LoRA 与正在使用的那一个（由服务端加载，对所有合成生效） */
export async function listCosyVoiceLoras(provider: Connection): Promise<ProviderLoras> {
  const response = await cosyVoiceFetch(provider, '/loras').catch((error) => {
    if (APICallError.isInstance(error) && error.statusCode === 404) {
      throw new Error('服务端没有提供 LoRA 接口（/loras），请更新部署脚本')
    }
    throw error
  })
  const { current = COSYVOICE_NO_LORA, loras = [] } = await response.json() as { current?: string, loras?: string[] }
  return { current, loras: loras.map(toProviderLora) }
}

/** 切换 LoRA，返回切换后正在使用的。服务端要重新加载权重，需要一些时间；失败时服务端仍使用原来的，抛出带着原因的错误 */
export async function selectCosyVoiceLora(provider: Connection, loraId: string): Promise<string> {
  // 不经过上面的合成队列：桌宠正在说一段很长的话时，也能在服务端合成完当前这句之后马上切换
  const response = await cosyVoiceFetch(provider, '/loras/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lora: loraId }),
  })
  const { current } = await response.json() as { current: string }
  return current
}

/** 删除音色（默认音色不能删除） */
export async function deleteCosyVoiceVoice(provider: Connection, voiceId: string): Promise<void> {
  await cosyVoiceFetch(provider, `/audio/voices/${encodeURIComponent(voiceId)}`, { method: 'DELETE' })
}
