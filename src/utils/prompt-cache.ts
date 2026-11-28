import type { LanguageModelMiddleware } from 'ai'

/**
 * 提示词缓存：服务商会缓存与之前的请求相同的开头，命中的部分便宜很多，第一个字也出得更快。
 * OpenAI、DeepSeek、通义、Gemini 等自动缓存；Anthropic 协议要在请求中标出缓存到哪里（最多 4 处），这里自动标上：
 * - 系统提示：人设、技能的使用说明，多次请求之间相同；
 * - 最后一条消息：工具执行的每一轮都在上一轮的消息后面追加，下一轮能从缓存中读出之前的全部内容；
 * - 倒数第二条消息：角色回复时，这一轮的参考信息附在最新一条用户消息后面（见 agent/prompts.ts 的 withTurnContext），
 *   标在上一轮的回复上，下一轮回复时之前的对话都能命中缓存。
 * 太短的内容（约 1024 tokens 以下）服务商不会缓存，也不会报错。
 */

type Prompt = Parameters<NonNullable<LanguageModelMiddleware['transformParams']>>[0]['params']['prompt']
type PromptMessage = Prompt[number]

const CACHE_CONTROL = { type: 'ephemeral' }

/** 要标上缓存的消息：最后一条系统消息，以及最后两条其他消息 */
function cachePoints(prompt: Prompt): Set<number> {
  const points = new Set<number>()
  let others = 0
  let system = false
  for (let index = prompt.length - 1; index >= 0; index--) {
    if (prompt[index]!.role === 'system') {
      if (!system) points.add(index)
      system = true
    }
    else if (others < 2) {
      points.add(index)
      others++
    }
  }
  return points
}

function withCacheControl(message: PromptMessage): PromptMessage {
  const options = message.providerOptions ?? {}
  return { ...message, providerOptions: { ...options, anthropic: { ...options.anthropic, cacheControl: CACHE_CONTROL } } } as PromptMessage
}

/** 给 Anthropic 协议的请求标上缓存位置（已经标过的不再重复标） */
export const anthropicCacheMiddleware: LanguageModelMiddleware = {
  specificationVersion: 'v3',
  transformParams: async ({ params }) => {
    const points = cachePoints(params.prompt)
    return { ...params, prompt: params.prompt.map((message, index) => (points.has(index) ? withCacheControl(message) : message)) }
  },
}
