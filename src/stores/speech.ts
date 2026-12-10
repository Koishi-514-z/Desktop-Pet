import type { GeneratedAudioFile } from 'ai'
import type { Provider } from '@/stores/providers'
import { createElevenLabs } from '@ai-sdk/elevenlabs'
import { createOpenAI } from '@ai-sdk/openai'
import { experimental_generateSpeech as generateSpeech } from 'ai'
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useProvidersStore } from '@/stores/providers'
import { createDashScopeSpeechModel } from '@/utils/dashscope'
import { stripEmotionTags, supportsEmotionTags } from '@/utils/emotion-tags'
import { stripMotionTags } from '@/utils/motion-tags'
import { createFishAudioSpeechModel } from '@/utils/fish-audio'
import { createGptSovitsSpeechModel } from '@/utils/gpt-sovits'
import { addHook } from '@/utils/hooks'
import { recordUsage } from '@/stores/usage'
import { createMiniMaxSpeechModel } from '@/utils/minimax'

// 根据 provider 配置的协议类型，创建对应的 AI SDK 语音合成模型实例
function resolveSpeechModel(provider: Provider) {
  const { apiKey, baseUrl, protocol } = provider
  const modelId = provider.selectedModelId

  switch (protocol) {
    case 'openai':
      return createOpenAI({ apiKey, baseURL: baseUrl }).speech(modelId)
    case 'elevenlabs':
      return createElevenLabs({ apiKey }).speech(modelId)
    case 'index-tts':
      // server 提供 OpenAI 兼容的 /audio/speech 接口；本地服务可不设 apiKey
      return createOpenAI({ apiKey, baseURL: baseUrl, name: 'index-tts' }).speech(modelId || 'index-tts')
    case 'gpt-sovits':
      // 同样没有开启跨域、只能逐句合成，另外换音色时服务端要重新加载权重
      return createGptSovitsSpeechModel(provider)
    case 'dashscope':
      // 千问的语音合成与 OpenAI 不兼容，使用百炼原生接口
      return createDashScopeSpeechModel(provider)
    case 'minimax':
      // MiniMax 的语音合成与 OpenAI 不兼容，使用 MiniMax 自家的 T2A v2 接口
      return createMiniMaxSpeechModel(provider)
    case 'fish-audio':
      // Fish Audio 的语音合成与 OpenAI 不兼容，使用 Fish Audio 自家的接口
      return createFishAudioSpeechModel(provider)
    default:
      throw new Error(`协议 ${protocol} 暂不支持语音合成`)
  }
}

export const useSpeechStore = defineStore('speech', () => {
  const providersStore = useProvidersStore()

  // 是否正在合成语音
  const isGenerating = ref(false)

  // 语音合成完成/出错时的钩子函数，用于进行相应处理
  const onFinishHooks = ref<((audio: GeneratedAudioFile) => Promise<void>)[]>([])
  const onErrorHooks = ref<((error: unknown) => Promise<void>)[]>([])

  // 交给语音合成服务商的文字：动作标签（{nod} 等）一律去掉；
  // 服务商理解情绪标签（[laughs]、[short pause] 等）时原样保留，否则去掉，免得念出来
  function speakableFor(provider: Provider | null, text: string) {
    const withoutMotions = stripMotionTags(text)
    return provider && supportsEmotionTags(provider) ? withoutMotions : stripEmotionTags(withoutMotions)
  }

  function toSpeakableText(text: string) {
    return speakableFor(providersStore.getCurrentTTSProvider(), text)
  }

  // 将文本转换为语音，完成后返回生成的音频文件，并通过 hooks 回调通知调用方。
  // abortSignal 用于取消（如打断时不再需要这句话），取消不算出错
  async function speak(text: string, options: { abortSignal?: AbortSignal } = {}) {
    const provider = providersStore.getCurrentTTSProvider()
    if (!provider) {
      onErrorHooks.value.forEach(hook => hook(new Error('未配置可用的 TTS Provider')))
      return
    }

    isGenerating.value = true
    try {
      const model = resolveSpeechModel(provider)
      const input = speakableFor(provider, text)
      const { audio } = await generateSpeech({
        model,
        text: input,
        voice: provider.selectedVoiceId || undefined,
        abortSignal: options.abortSignal,
        // index-tts 本地服务只输出 wav
        ...(provider.protocol === 'index-tts' ? { outputFormat: 'wav' } : {}),
      })
      // 用量：语音合成一般按字符计费（统计的是实际发送的文字，包括情绪标签）
      recordUsage(
        { providerId: provider.id, providerName: provider.name, modelId: model.modelId || '默认模型', kind: 'tts' },
        { characters: [...input].length },
      )

      onFinishHooks.value.forEach(hook => hook(audio))
      return audio
    }
    catch (error) {
      if (options.abortSignal?.aborted) return
      onErrorHooks.value.forEach(hook => hook(error))
    }
    finally {
      isGenerating.value = false
    }
  }

  // 添加语音合成完成/出错时的钩子函数，返回取消注册的函数（组件卸载时应调用）
  function onFinish(hook: (audio: GeneratedAudioFile) => Promise<void>) {
    return addHook(onFinishHooks, hook)
  }

  function onError(hook: (error: unknown) => Promise<void>) {
    return addHook(onErrorHooks, hook)
  }

  return {
    isGenerating,
    toSpeakableText,
    speak,
    onFinish,
    onError,
  }
})
