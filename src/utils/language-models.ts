import type { LanguageModel, LanguageModelMiddleware } from 'ai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { wrapLanguageModel } from 'ai'
import { anthropicCacheMiddleware } from '@/utils/prompt-cache'

/**
 * 一个语言模型：服务商的连接信息与模型 id。只有普通数据，可以发给 Agent 进程，由那里创建模型实例
 * （界面中用 utils/llm.ts 的 resolveLanguageModel 创建）
 */
export interface ModelSpec {
  providerId: string
  providerName: string
  /** 服务商的协议，如 openai、anthropic、google */
  protocol: string
  baseUrl: string
  apiKey: string
  modelId: string
}

/** 用量统计中记录的来源：哪个服务商的哪个模型 */
export interface ModelUsageSource {
  providerId: string
  providerName: string
  modelId: string
}

export interface LanguageModelOptions {
  /** 发起请求用的 fetch，省略时用全局的 fetch */
  fetch?: typeof globalThis.fetch
  /** 每次调用结束时的用量（AI SDK 的 usage 对象）；被打断、出错的请求拿不到用量，不会调用 */
  onUsage?: (usage: unknown) => void
}

const CHAT_PROTOCOLS = ['openai', 'anthropic', 'google']

/** 这个协议的服务商能不能用来对话 */
export function supportsChat(protocol: string): boolean {
  return CHAT_PROTOCOLS.includes(protocol)
}

export function usageSourceOf(spec: ModelSpec): ModelUsageSource {
  return { providerId: spec.providerId, providerName: spec.providerName, modelId: spec.modelId }
}

/**
 * 创建 AI SDK 的语言模型实例。onUsage 以中间件的形式包在模型外面，用到这个模型的地方都会自动记录用量；
 * Anthropic 协议还要标出提示词缓存的位置才会缓存（见 utils/prompt-cache.ts），其他协议由服务商自动缓存
 */
export function createLanguageModel(spec: ModelSpec, options: LanguageModelOptions = {}): LanguageModel {
  const middleware = [
    ...(options.onUsage ? [usageMiddleware(options.onUsage)] : []),
    ...(spec.protocol === 'anthropic' ? [anthropicCacheMiddleware] : []),
  ]
  const model = createProviderModel(spec, options.fetch)
  return middleware.length ? wrapLanguageModel({ model, middleware }) : model
}

type LanguageModelInstance = Parameters<typeof wrapLanguageModel>[0]['model']

function createProviderModel({ apiKey, baseUrl, protocol, modelId }: ModelSpec, fetch?: typeof globalThis.fetch): LanguageModelInstance {
  switch (protocol) {
    case 'openai':
      // 使用 chat() 对应 Chat Completions 协议，兼容大多数第三方 OpenAI 兼容平台
      return createOpenAI({ apiKey, baseURL: baseUrl, fetch }).chat(modelId)
    case 'anthropic':
      return createAnthropic({ apiKey, baseURL: baseUrl, fetch })(modelId)
    case 'google':
      return createGoogleGenerativeAI({ apiKey, baseURL: baseUrl, fetch })(modelId)
    default:
      throw new Error(`协议 ${protocol} 暂不支持对话`)
  }
}

/** 调用结束时报告用量：流式输出在收到结束标记时报告 */
export function usageMiddleware(onUsage: (usage: unknown) => void): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate()
      onUsage(result.usage)
      return result
    },
    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream()
      return {
        ...rest,
        stream: stream.pipeThrough(new TransformStream({
          transform(part, controller) {
            if (part.type === 'finish') onUsage(part.usage)
            controller.enqueue(part)
          },
        })),
      }
    },
  }
}
