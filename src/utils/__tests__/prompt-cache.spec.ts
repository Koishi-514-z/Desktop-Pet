import type { Provider } from '@/stores/providers'
import { generateText } from 'ai'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveLanguageModel } from '@/utils/llm'
import { anthropicCacheMiddleware } from '@/utils/prompt-cache'

type TransformOptions = Parameters<NonNullable<typeof anthropicCacheMiddleware.transformParams>>[0]
type Prompt = TransformOptions['params']['prompt']

const CACHE = { anthropic: { cacheControl: { type: 'ephemeral' } } }

function provider(patch: Partial<Provider>): Provider {
  return {
    id: 'test', name: 'Test', category: 'llm', protocol: 'anthropic', baseUrl: 'https://api.anthropic.test/v1',
    apiKey: 'sk-test', models: [], selectedModelId: 'claude-test', isValid: true,
    validator: async () => true, listModels: async () => [], ...patch,
  }
}

// 记录发出的请求，返回一条最简单的回复
function captureRequests(response: unknown) {
  const bodies: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } })
  }))
  return bodies
}

const messages = [
  { role: 'user' as const, content: '早上好' },
  { role: 'assistant' as const, content: '早呀～' },
  { role: 'user' as const, content: '今天天气怎么样' },
]

beforeEach(() => {
  // 模型外面包着用量统计，记录到 store 中
  setActivePinia(createPinia())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Anthropic 协议的提示词缓存', () => {
  it('标在系统提示与最后两条消息上，保留原有的其他设置', async () => {
    const prompt: Prompt = [
      { role: 'system', content: '人设' },
      { role: 'user', content: [{ type: 'text', text: '早上好' }] },
      { role: 'assistant', content: [{ type: 'text', text: '早呀～' }] },
      { role: 'user', content: [{ type: 'text', text: '今天天气怎么样' }], providerOptions: { anthropic: { other: true } } },
    ]
    const params = await anthropicCacheMiddleware.transformParams!({ type: 'generate', params: { prompt }, model: {} } as unknown as TransformOptions)
    expect(params.prompt.map((message) => message.providerOptions)).toEqual([
      CACHE,
      undefined,
      CACHE,
      { anthropic: { other: true, cacheControl: { type: 'ephemeral' } } },
    ])
    // 不改动原来的消息
    expect(prompt[0]!.providerOptions).toBeUndefined()
  })

  it('发出的请求中，系统提示与最后两条消息带着 cache_control', async () => {
    const bodies = captureRequests({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-test',
      content: [{ type: 'text', text: '晴天哦' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 2 },
    })
    await generateText({ model: resolveLanguageModel(provider({})), system: '人设', messages })

    const body = bodies[0] as { system: { cache_control?: unknown }[], messages: { content: { cache_control?: unknown }[] }[] }
    expect(body.system[0]!.cache_control).toEqual({ type: 'ephemeral' })
    expect(body.messages.map((message) => message.content.at(-1)!.cache_control)).toEqual([undefined, { type: 'ephemeral' }, { type: 'ephemeral' }])
  })

  it('其他协议的服务商自动缓存，不加标记', async () => {
    const bodies = captureRequests({
      id: 'chat_1', object: 'chat.completion', created: 0, model: 'qwen-plus',
      choices: [{ index: 0, message: { role: 'assistant', content: '晴天哦' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    })
    await generateText({ model: resolveLanguageModel(provider({ protocol: 'openai', baseUrl: 'https://api.openai.test/v1', selectedModelId: 'qwen-plus' })), system: '人设', messages })
    expect(JSON.stringify(bodies[0])).not.toContain('cache_control')
  })
})
