import type { AgentResult, AgentRunOptions, PermissionRequest } from '@/agent'
import type { CharacterTurn } from '@/character/types'
import type { RemoteAgent } from '@/host/remote'
import { MockLanguageModelV3 } from 'ai/test'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type StreamPart = Awaited<ReturnType<MockLanguageModelV3['doStream']>>['stream'] extends ReadableStream<infer T> ? T : never

const mocks = vi.hoisted(() => ({
  model: null as unknown,
  // 按 provider 与模型 ID 给出模型；不设置时都用 model
  resolveModel: null as null | ((providerId: string, modelId: string) => unknown),
  runAgent: vi.fn<(options: AgentRunOptions) => Promise<AgentResult | null>>(),
  // 角色状态：按场景整理出的说明（默认没有要说的，不附加任何内容），以及用来更新的每一轮
  characterText: (_scene: string): string => '',
  characterTurns: [] as CharacterTurn[],
  // 保存的数据（模拟界面刷新前保存的会话）
  stored: new Map<string, unknown>(),
  // Agent 进程（null：没有连上，在界面中运行）与连接上时的回调
  remote: null as RemoteAgent | null,
  connectListeners: [] as ((agent: RemoteAgent) => void)[],
}))

// 测试用的角色状态：说明由 characterText 决定，更新时记下这一轮
vi.mock('@/character/modules', async () => {
  const { defineCharacterModule } = await import('@/character/engine')
  return {
    CHARACTER_MODULES: [defineCharacterModule<Record<string, never>>({
      key: 'emotion',
      label: '情绪',
      version: 1,
      initial: () => ({}),
      describe: (_state, { scene }) => mocks.characterText(scene),
      observe: (state, turn) => {
        mocks.characterTurns.push(turn)
        return state
      },
    })],
  }
})

// 会话数据保存在内存里（不用 IndexedDB）
vi.mock('@/composables/storage', async () => {
  const { ref } = await import('vue')
  return {
    useIndexedDBStorage: <T>(key: string, initial: T) => ({
      data: ref(mocks.stored.has(key) ? structuredClone(mocks.stored.get(key)) as T : initial),
      ready: Promise.resolve(),
    }),
  }
})
vi.mock('@/host/sidecar', () => ({
  sidecarEnabled: () => false,
  sidecarAgent: async () => mocks.remote,
  nextSidecarConnection: async () => null,
  onSidecarConnect: (listener: (agent: RemoteAgent) => void) => {
    mocks.connectListeners.push(listener)
    return () => {}
  },
}))
vi.mock('@/utils/llm', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/llm')>(),
  resolveLanguageModel: (provider: { id: string }, modelId?: string) => mocks.resolveModel?.(provider.id, modelId ?? '') ?? mocks.model,
  // Agent 拿到的是模型的连接信息，（不在桌面应用中时）在界面中运行时再创建模型
  languageModelOf: (spec: { providerId: string, modelId: string }) => mocks.resolveModel?.(spec.providerId, spec.modelId) ?? mocks.model,
}))
vi.mock('@/agent', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/agent')>(),
  runAgent: mocks.runAgent,
}))

import { DIALOG_BUDGET } from '@/agent/compact'
import { TURN_CONTEXT_HEADER } from '@/agent/prompts'
import { CHARACTER_STATE_HEADER } from '@/character/engine'
import { useAgentStore } from '@/stores/agent'
import { useCharacterStore } from '@/stores/character'
import { useChatStore } from '@/stores/chat'
import { useLanguageStore } from '@/stores/language'
import { useMemoryStore } from '@/stores/memory'
import { useModelsStore } from '@/stores/models'
import { buildReplyLanguagePrompt } from '@/utils/language'

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

/**
 * 流式回复的模型：每次调用依次输出 replies 中的一段段文字。
 * hang 为 true 的回复输出完文字后不结束，一直等到请求被取消（和真实的请求一样，取消时流以 AbortError 出错）
 */
function streamingModel(replies: { deltas: string[], hang?: boolean }[]) {
  return new MockLanguageModelV3({
    doStream: async ({ abortSignal }) => {
      const reply = replies.shift()
      if (!reply) throw new Error('没有更多预设的回复')
      const stream = new ReadableStream<StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] })
          controller.enqueue({ type: 'text-start', id: 'text' })
          for (const delta of reply.deltas) controller.enqueue({ type: 'text-delta', id: 'text', delta })
          if (reply.hang) {
            abortSignal?.addEventListener('abort', () => controller.error(new DOMException('请求被取消', 'AbortError')))
            return
          }
          controller.enqueue({ type: 'text-end', id: 'text' })
          controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage })
          controller.close()
        },
      })
      return { stream }
    },
  })
}

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  mocks.runAgent.mockReset()
  // 普通闲聊：Agent 判断不需要技能
  mocks.runAgent.mockResolvedValue(null)
  mocks.resolveModel = null
  mocks.characterText = () => ''
  mocks.characterTurns.length = 0
  mocks.stored.clear()
  mocks.remote = null
  mocks.connectListeners.length = 0
  // store 中注册了 onMounted，在组件外创建时 Vue 会给出提示，这里不关心
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('打断对话', () => {
  it('生成回复时打断：已经说出的部分保留并标记为被打断，不算出错，也不再往语音管线送文字', async () => {
    mocks.model = streamingModel([{ deltas: ['从前有座山，', '山里有座庙。'], hang: true }])
    const chat = useChatStore()
    const chunks: string[] = []
    const onError = vi.fn(async () => {})
    const onFinish = vi.fn(async () => {})
    const onInterrupt = vi.fn(async () => {})
    chat.onChunk(async (delta) => { chunks.push(delta) })
    chat.onError(onError)
    chat.onFinish(onFinish)
    chat.onInterrupt(onInterrupt)

    const reply = chat.sendMessage('讲个故事')
    await vi.waitFor(() => expect(chunks.join('')).toBe('从前有座山，山里有座庙。'))
    expect(chat.isStreaming).toBe(true)

    chat.interrupt()
    // 界面立即恢复，语音管线收到通知
    expect(chat.isStreaming).toBe(false)
    expect(onInterrupt).toHaveBeenCalledTimes(1)

    await expect(reply).resolves.toBe('从前有座山，山里有座庙。')
    expect(chat.visibleMessages.at(-1)).toMatchObject({ role: 'assistant', content: '从前有座山，山里有座庙。', interrupted: true })
    expect(onError).not.toHaveBeenCalled()
    expect(onFinish).not.toHaveBeenCalled()
    expect(chunks.join('')).toBe('从前有座山，山里有座庙。')
  })

  it('执行工具时打断：取消 Agent 的请求，还没有内容的占位回复被移除', async () => {
    let agentSignal: AbortSignal | undefined
    mocks.runAgent.mockImplementation(({ abortSignal }) => new Promise((_, reject) => {
      agentSignal = abortSignal
      abortSignal?.addEventListener('abort', () => reject(abortSignal.reason))
    }))
    mocks.model = streamingModel([])
    const chat = useChatStore()
    const onError = vi.fn(async () => {})
    chat.onError(onError)

    const reply = chat.sendMessage('帮我查一下明天的天气')
    await vi.waitFor(() => expect(agentSignal).toBeDefined())
    chat.interrupt()

    expect(agentSignal!.aborted).toBe(true)
    await expect(reply).resolves.toBe('')
    expect(chat.visibleMessages.map((message) => message.role)).toEqual(['user'])
    expect(onError).not.toHaveBeenCalled()
  })

  it('只是语音还没播完时打断也会通知语音管线；排在后面的回复照常进行', async () => {
    mocks.model = streamingModel([{ deltas: ['第一句'], hang: true }, { deltas: ['第二个回答'] }])
    const chat = useChatStore()
    const onInterrupt = vi.fn(async () => {})
    chat.onInterrupt(onInterrupt)

    // 没有在生成回复
    chat.interrupt()
    expect(onInterrupt).toHaveBeenCalledTimes(1)

    const first = chat.sendMessage('第一个问题')
    const second = chat.sendMessage('第二个问题')
    await vi.waitFor(() => expect(chat.visibleMessages.at(-1)?.content).toBe('第一句'))
    chat.interrupt()

    await expect(first).resolves.toBe('第一句')
    await expect(second).resolves.toBe('第二个回答')
    expect(chat.visibleMessages.map((message) => [message.role, message.content, !!message.interrupted])).toEqual([
      ['user', '第一个问题', false],
      ['assistant', '第一句', true],
      ['user', '第二个问题', false],
      ['assistant', '第二个回答', false],
    ])
  })
})

// 发给模型的一条消息的文字
type PromptMessage = MockLanguageModelV3['doStreamCalls'][number]['prompt'][number]
const promptText = (message: PromptMessage | undefined) =>
  typeof message?.content === 'string'
    ? message.content
    : message?.content.map((part) => ('text' in part ? part.text : '')).join('') ?? ''
const systemOf = (model: MockLanguageModelV3, index: number) => model.doStreamCalls[index]!.prompt.find((message) => message.role === 'system')?.content ?? ''

describe('回复语言', () => {
  it('设置了显示语言时，回复语言的要求附在最新一条用户消息后面，改回不指定后马上生效；会话中保存用户的原话', async () => {
    const model = streamingModel([{ deltas: ['こんにちは！'] }, { deltas: ['你好！'] }])
    mocks.model = model
    const chat = useChatStore()
    const language = useLanguageStore()

    language.displayLanguage = 'ja'
    await expect(chat.sendMessage('你好')).resolves.toBe('こんにちは！')
    expect(promptText(model.doStreamCalls[0]!.prompt.at(-1))).toBe(`你好\n\n${TURN_CONTEXT_HEADER}\n${buildReplyLanguagePrompt('ja')}`)
    expect(chat.currentSession!.messages.find((message) => message.role === 'user')!.content).toBe('你好')

    language.displayLanguage = ''
    await chat.sendMessage('再说一次')
    expect(promptText(model.doStreamCalls[1]!.prompt.at(-1))).toBe('再说一次')
  })
})

describe('提示词缓存', () => {
  it('系统提示词每轮都相同；想起的记忆与技能执行结果附在最新一条用户消息后面，之后的请求中不再带着', async () => {
    const model = streamingModel([{ deltas: ['明天要下雨哦'] }, { deltas: ['不客气～'] }])
    mocks.model = model
    const chat = useChatStore()
    vi.spyOn(useMemoryStore(), 'recall')
      .mockResolvedValueOnce({ memories: [{ id: 1, category: 'profile', content: '用户住在杭州', core: false }], prompt: '# 关于用户的记忆\n- 用户住在杭州', facts: '', semantic: true } as never)
      .mockResolvedValueOnce(null)
    mocks.runAgent
      .mockResolvedValueOnce({ skills: [], toolCalls: [{ toolName: 'get_weather', input: { city: '杭州' }, output: { weather: '小雨' } }], displays: [], summary: '杭州明天小雨。' })
      .mockResolvedValueOnce(null)

    await chat.sendMessage('明天天气怎么样')
    await chat.sendMessage('谢谢')
    const [first, second] = model.doStreamCalls.map((call) => call.prompt)

    expect(systemOf(model, 1)).toBe(systemOf(model, 0))
    expect(systemOf(model, 0)).not.toContain('用户住在杭州')
    const latest = promptText(first!.at(-1))
    expect(latest.startsWith(`明天天气怎么样\n\n${TURN_CONTEXT_HEADER}\n# 关于用户的记忆\n- 用户住在杭州`)).toBe(true)
    expect(latest).toContain('# 本轮技能执行结果')
    expect(latest).toContain('杭州明天小雨。')
    // 第二轮：第一轮的消息不再带着参考信息，和之前的请求开头相同
    expect(second!.map((message) => [message.role, promptText(message)])).toEqual([
      ['system', systemOf(model, 0)],
      ['user', '明天天气怎么样'],
      ['assistant', '明天要下雨哦'],
      ['user', '谢谢'],
    ])
  })
})

describe('情绪标签', () => {
  // 发给模型的某条消息的文字
  const textOf = (message: { content: unknown } | undefined) =>
    typeof message?.content === 'string'
      ? message.content
      : (message?.content as { type: string, text?: string }[] | undefined)?.map((part) => part.text ?? '').join('') ?? ''

  it('显示的文字去掉标签，另存带标签的原文；之后只有角色扮演阶段的历史带标签', async () => {
    const model = streamingModel([{ deltas: ['[happy]你好', '呀！[gig', 'gles]'] }, { deltas: ['[calm]好的。'] }])
    mocks.model = model
    const chat = useChatStore()
    const recall = vi.spyOn(useMemoryStore(), 'recall').mockResolvedValue(null)

    await expect(chat.sendMessage('早上好')).resolves.toBe('你好呀！')
    const reply = chat.currentSession!.messages.find((message) => message.role === 'assistant')!
    expect(reply).toMatchObject({ content: '你好呀！', rawContent: '[happy]你好呀！[giggles]' })

    await chat.sendMessage('今天做什么')
    // 角色扮演阶段：桌宠之前的回复带着标签
    const history = model.doStreamCalls[1]!.prompt.find((message) => message.role === 'assistant')
    expect(textOf(history)).toBe('[happy]你好呀！[giggles]')
    // 检索记忆、意图识别与工具执行：不带标签
    expect(textOf(recall.mock.calls[1]![0].find((message) => message.role === 'assistant'))).toBe('你好呀！')
    expect(textOf(mocks.runAgent.mock.calls[1]![0].messages.find((message) => message.role === 'assistant'))).toBe('你好呀！')
  })

  it('以前保存的回复没有原文时，历史中用显示的文字', async () => {
    const model = streamingModel([{ deltas: ['[happy]你好呀！'] }, { deltas: ['好的。'] }])
    mocks.model = model
    const chat = useChatStore()
    vi.spyOn(useMemoryStore(), 'recall').mockResolvedValue(null)

    await chat.sendMessage('早上好')
    delete chat.currentSession!.messages.find((message) => message.role === 'assistant')!.rawContent
    await chat.sendMessage('今天做什么')
    expect(textOf(model.doStreamCalls[1]!.prompt.find((message) => message.role === 'assistant'))).toBe('你好呀！')
  })
})

describe('音频附件', () => {
  it('附带的音频保存在用户消息上，发给模型时附上音频标记（文件名与时长）；只发音频时也能发送', async () => {
    const model = streamingModel([{ deltas: ['好的'] }])
    mocks.model = model
    const chat = useChatStore()
    vi.spyOn(useMemoryStore(), 'recall').mockResolvedValue(null)

    const audios = [{ id: 'aud_1', name: '会议.m4a', duration: 125, size: 100 }]
    await chat.sendMessage('', { audios })
    const user = chat.currentSession!.messages.find((message) => message.role === 'user')!
    expect(user.audios).toEqual(audios)
    expect(chat.currentSession!.title).toBe('会议.m4a')

    const sent = mocks.runAgent.mock.calls[0]![0].messages.at(-1)!
    expect(sent.content).toBe('（发送了 1 个音频）\n\n【附音频：aud_1｜会议.m4a｜2:05】')
  })
})

describe('文档附件', () => {
  it('附带的文档保存在用户消息上，发给模型时附上文件标记（文件名与大小）；只发文档时也能发送', async () => {
    const model = streamingModel([{ deltas: ['好的'] }])
    mocks.model = model
    const chat = useChatStore()
    vi.spyOn(useMemoryStore(), 'recall').mockResolvedValue(null)

    const documents = [{ id: 'doc_1', name: '合同.docx', size: 2048 }]
    await chat.sendMessage('', { documents })
    const user = chat.currentSession!.messages.find((message) => message.role === 'user')!
    expect(user.documents).toEqual(documents)
    expect(chat.currentSession!.title).toBe('合同.docx')

    const sent = mocks.runAgent.mock.calls[0]![0].messages.at(-1)!
    expect(sent.content).toBe('（发送了 1 个文件）\n\n【附文件：doc_1｜合同.docx｜2.0 KB】')
  })
})

describe('授权请求', () => {
  const request = (title: string, kind = 'files-write'): PermissionRequest => ({ kind, title, reason: '测试' })

  it('同一轮中同时请求授权时依次显示，之前的请求不会因为来了新的请求就被当成拒绝', async () => {
    mocks.model = streamingModel([{ deltas: ['写好了'] }])
    let decisions: boolean[] = []
    mocks.runAgent.mockImplementation(async ({ requestPermission }) => {
      // 模型在同一轮中并行调用了两个需要授权的工具
      decisions = await Promise.all([requestPermission!(request('新建文件「a.txt」')), requestPermission!(request('新建文件「b.txt」'))])
      return null
    })
    const chat = useChatStore()

    const reply = chat.sendMessage('写两个文件')
    await vi.waitFor(() => expect(chat.pendingPermission?.request.title).toBe('新建文件「a.txt」'))
    expect(chat.queuedPermissionCount).toBe(1)

    chat.respondPermission('once')
    expect(chat.pendingPermission?.request.title).toBe('新建文件「b.txt」')
    expect(chat.queuedPermissionCount).toBe(0)
    chat.respondPermission('deny')

    await expect(reply).resolves.toBe('写好了')
    expect(decisions).toEqual([true, false])
    expect(chat.pendingPermission).toBeNull()
  })

  it('选了「始终允许」后，排在后面的同类请求直接通过', async () => {
    mocks.model = streamingModel([{ deltas: ['好了'] }])
    let decisions: boolean[] = []
    mocks.runAgent.mockImplementation(async ({ requestPermission }) => {
      decisions = await Promise.all([
        requestPermission!(request('查看当前窗口', 'screen-capture')),
        requestPermission!(request('再看一次窗口', 'screen-capture')),
        requestPermission!(request('新建文件「a.txt」')),
      ])
      return null
    })
    const chat = useChatStore()

    const reply = chat.sendMessage('看看屏幕，再记下来')
    await vi.waitFor(() => expect(chat.pendingPermission?.request.title).toBe('查看当前窗口'))
    expect(chat.queuedPermissionCount).toBe(2)
    chat.respondPermission('always')
    // 同类的第二个请求不再显示，直接轮到写文件
    expect(chat.pendingPermission?.request.title).toBe('新建文件「a.txt」')
    chat.respondPermission('once')

    await reply
    expect(decisions).toEqual([true, true, true])
    expect(useAgentStore().isAlwaysAllowed('screen-capture')).toBe(true)
  })

  it('打断时拒绝正在显示与排队的请求，这一轮之后才到的请求也直接拒绝', async () => {
    mocks.model = streamingModel([])
    let options: AgentRunOptions | undefined
    let decisions: boolean[] = []
    mocks.runAgent.mockImplementation(async (runOptions) => {
      options = runOptions
      decisions = await Promise.all([runOptions.requestPermission!(request('新建文件「a.txt」')), runOptions.requestPermission!(request('新建文件「b.txt」'))])
      return null
    })
    const chat = useChatStore()

    const reply = chat.sendMessage('写两个文件')
    await vi.waitFor(() => expect(chat.pendingPermission).not.toBeNull())
    chat.interrupt()
    await expect(reply).resolves.toBe('')
    expect(decisions).toEqual([false, false])
    expect(chat.pendingPermission).toBeNull()
    expect(chat.queuedPermissionCount).toBe(0)

    // 不能中途取消的工具在打断之后才请求授权：不再显示卡片
    await expect(options!.requestPermission!(request('新建文件「c.txt」'))).resolves.toBe(false)
    expect(chat.pendingPermission).toBeNull()
  })

  it('这一轮结束时还在等待的请求视为拒绝', async () => {
    mocks.model = streamingModel([{ deltas: ['好的'] }])
    let pending: Promise<boolean> | undefined
    mocks.runAgent.mockImplementation(async ({ requestPermission }) => {
      pending = requestPermission!(request('新建文件「a.txt」'))
      return null
    })
    const chat = useChatStore()

    await chat.sendMessage('写个文件')
    await expect(pending).resolves.toBe(false)
    expect(chat.pendingPermission).toBeNull()
  })
})

describe('对话历史', () => {
  type Prompt = MockLanguageModelV3['doStreamCalls'][number]['prompt']
  const textOf = (message: Prompt[number]) =>
    typeof message.content === 'string'
      ? message.content
      : message.content.map((part) => ('text' in part ? part.text : '')).join('')
  const historyOf = (prompt: Prompt) => prompt.filter((message) => message.role !== 'system')

  it('会话很长时，角色回复只带最近的对话，连续几轮的开头相同；交给 Agent 的对话不受影响', async () => {
    const model = streamingModel([{ deltas: ['好的'] }, { deltas: ['嗯嗯'] }])
    mocks.model = model
    const chat = useChatStore()
    vi.spyOn(useMemoryStore(), 'recall').mockResolvedValue(null)
    chat.createNewSession()
    // 之前已经聊了 30 轮，每条 1000 字
    for (let index = 0; index < 30; index++) {
      chat.currentSession!.messages.push(
        { role: 'user', content: `问题 ${index}`.padEnd(1000, '。') },
        { role: 'assistant', content: `回答 ${index}`.padEnd(1000, '。') },
      )
    }

    await chat.sendMessage('最新的问题')
    const history = historyOf(model.doStreamCalls[0]!.prompt)
    expect(history.reduce((sum, message) => sum + textOf(message).length, 0)).toBeLessThanOrEqual(DIALOG_BUDGET)
    expect(history[0]!.role).toBe('user')
    expect(textOf(history[0]!)).toMatch(/^问题 24/)
    expect(textOf(history.at(-1)!)).toBe('最新的问题')
    // 意图识别与工具执行各自只看最近几条，交给它们的对话不在这里截
    expect(mocks.runAgent.mock.calls[0]![0].messages).toHaveLength(61)

    await chat.sendMessage('再问一个')
    const next = historyOf(model.doStreamCalls[1]!.prompt)
    expect(next[0]).toEqual(history[0])
    expect(next.length).toBe(history.length + 2)
  })
})

describe('指定技能', () => {
  it('发送时指定的技能记在用户消息上并交给 Agent；被禁用的技能会被忽略', async () => {
    mocks.model = streamingModel([{ deltas: ['好的'] }, { deltas: ['嗯'] }])
    const chat = useChatStore()
    vi.spyOn(useMemoryStore(), 'recall').mockResolvedValue(null)

    await chat.sendMessage('开源 TTS 技术路线', { requestedSkills: ['research'] })
    expect(chat.currentSession!.messages.find((message) => message.role === 'user')).toMatchObject({ content: '开源 TTS 技术路线', requestedSkills: ['research'] })
    expect(mocks.runAgent.mock.calls[0]![0].requestedSkills).toEqual(['research'])

    useAgentStore().setSkillEnabled('web', false)
    await chat.sendMessage('最近的新闻', { requestedSkills: ['web'] })
    const latest = chat.currentSession!.messages.filter((message) => message.role === 'user').at(-1)!
    expect(latest.requestedSkills).toBeUndefined()
  })
})

describe('角色状态', () => {
  beforeEach(() => {
    mocks.characterText = (scene) => `心情不错（${scene}）`
  })

  it('普通聊天：回复前读取角色状态，放在这一轮参考信息的最前面；回复后用这一轮更新', async () => {
    const model = streamingModel([{ deltas: ['[happy] 太好啦，', '恭喜你！'] }])
    mocks.model = model
    useLanguageStore().displayLanguage = 'ja'
    const chat = useChatStore()

    await chat.sendMessage('今天被老板夸了')
    const latest = promptText(model.doStreamCalls[0]!.prompt.at(-1))
    expect(latest.startsWith(`今天被老板夸了\n\n${TURN_CONTEXT_HEADER}\n${CHARACTER_STATE_HEADER}\n`)).toBe(true)
    // 回复语言仍在最后
    expect(latest).toContain(`## 情绪\n心情不错（chat）\n\n${buildReplyLanguagePrompt('ja')}`)

    await vi.waitFor(() => expect(mocks.characterTurns).toHaveLength(1))
    expect(mocks.characterTurns[0]).toMatchObject({
      scene: 'chat',
      request: '今天被老板夸了',
      reply: '太好啦，恭喜你！',
      rawReply: '[happy] 太好啦，恭喜你！',
      emotionTags: ['happy'],
      history: [],
      skills: [],
      interrupted: false,
    })
    expect(mocks.characterTurns[0]!.trigger).toBeUndefined()
  })

  it('用到技能时是在总结执行结果；主动交互时带着时机的名称，事件的说明作为这一轮的内容', async () => {
    const model = streamingModel([{ deltas: ['明天要下雨哦'] }, { deltas: ['该吃午饭啦'] }])
    mocks.model = model
    mocks.runAgent.mockResolvedValueOnce({ skills: [{ id: 'weather', name: '天气', tools: {} }], toolCalls: [], displays: [], summary: '杭州明天小雨。' } as never)
    const chat = useChatStore()

    await chat.sendMessage('明天天气怎么样')
    await chat.speakProactively('到了午饭时间，提醒用户吃饭', { label: '午饭时间' })
    expect(promptText(model.doStreamCalls[0]!.prompt.at(-1))).toContain('心情不错（task）')
    expect(promptText(model.doStreamCalls[1]!.prompt.at(-1))).toContain('心情不错（proactive）')

    await vi.waitFor(() => expect(mocks.characterTurns).toHaveLength(2))
    expect(mocks.characterTurns[0]).toMatchObject({ scene: 'task', skills: ['天气'], reply: '明天要下雨哦' })
    expect(mocks.characterTurns[1]).toMatchObject({
      scene: 'proactive',
      trigger: '午饭时间',
      request: '到了午饭时间，提醒用户吃饭',
      reply: '该吃午饭啦',
      history: [{ role: 'user', content: '明天天气怎么样' }, { role: 'assistant', content: '明天要下雨哦' }],
    })
  })

  it('提醒等系统事件也会读取和更新', async () => {
    const model = streamingModel([{ deltas: ['该喝水啦'] }])
    mocks.model = model
    const chat = useChatStore()

    await chat.speakProactively('用户设定的提醒时间到了：喝水')
    expect(promptText(model.doStreamCalls[0]!.prompt.at(-1))).toContain('心情不错（event）')
    await vi.waitFor(() => expect(mocks.characterTurns).toHaveLength(1))
    expect(mocks.characterTurns[0]).toMatchObject({ scene: 'event', request: '用户设定的提醒时间到了：喝水' })
  })

  it('被打断时用已经说出的部分更新，标记为被打断；什么都还没说就被打断时不更新', async () => {
    mocks.model = streamingModel([{ deltas: ['从前有座山，'], hang: true }])
    const chat = useChatStore()
    const chunks: string[] = []
    chat.onChunk(async (delta) => { chunks.push(delta) })

    const reply = chat.sendMessage('讲个故事')
    await vi.waitFor(() => expect(chunks.join('')).toBe('从前有座山，'))
    chat.interrupt()
    await reply
    await vi.waitFor(() => expect(mocks.characterTurns).toHaveLength(1))
    expect(mocks.characterTurns[0]).toMatchObject({ reply: '从前有座山，', interrupted: true })

    let agentSignal: AbortSignal | undefined
    mocks.runAgent.mockImplementationOnce(({ abortSignal }) => new Promise((_, reject) => {
      agentSignal = abortSignal
      abortSignal?.addEventListener('abort', () => reject(abortSignal.reason))
    }))
    const second = chat.sendMessage('帮我查一下明天的天气')
    await vi.waitFor(() => expect(agentSignal).toBeDefined())
    chat.interrupt()
    await second
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mocks.characterTurns).toHaveLength(1)
  })
})

describe('各部分使用的模型', () => {
  it('角色回复用对话模型；意图识别、工具执行、识图、记忆提取、角色状态判断用各自指定的模型', async () => {
    const chatModel = streamingModel([{ deltas: ['[happy] 你好呀！'] }])
    // 单独指定的模型用 { picked: 模型 ID } 代替，便于看出每一部分拿到的是哪个
    mocks.resolveModel = (providerId, modelId) => (providerId === 'openai' ? { picked: modelId } : chatModel)
    const models = useModelsStore()
    for (const role of ['router', 'executor', 'vision', 'memoryExtract', 'characterAppraisal'] as const) {
      models.setChoice(role, { providerId: 'openai', modelId: `${role}-model` })
    }
    const memorize = vi.spyOn(useMemoryStore(), 'memorize').mockResolvedValue([])
    const afterTurn = vi.spyOn(useCharacterStore(), 'afterTurn').mockResolvedValue()
    const chat = useChatStore()

    await expect(chat.sendMessage('你好')).resolves.toBe('你好呀！')

    expect(mocks.runAgent).toHaveBeenCalledWith(expect.objectContaining({
      model: { picked: 'executor-model' },
      routerModel: { picked: 'router-model' },
      visionModel: { picked: 'vision-model' },
    }))
    expect(memorize).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ model: { picked: 'memoryExtract-model' } }))
    await vi.waitFor(() => expect(afterTurn).toHaveBeenCalledWith(expect.anything(), expect.anything(), { model: { picked: 'characterAppraisal-model' } }))
  })

  it('没有单独指定时都用对话模型', async () => {
    mocks.model = streamingModel([{ deltas: ['你好呀！'] }])
    const memorize = vi.spyOn(useMemoryStore(), 'memorize').mockResolvedValue([])
    const afterTurn = vi.spyOn(useCharacterStore(), 'afterTurn').mockResolvedValue()
    const chat = useChatStore()

    await chat.sendMessage('你好')

    expect(mocks.runAgent).toHaveBeenCalledWith(expect.objectContaining({ model: mocks.model, routerModel: mocks.model, visionModel: mocks.model }))
    expect(memorize).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ model: mocks.model }))
    await vi.waitFor(() => expect(afterTurn).toHaveBeenCalledWith(expect.anything(), expect.anything(), { model: mocks.model }))
  })
})

describe('界面刷新后接回 Agent 进程中的运行', () => {
  // 连接上时 MCP 的配置也会发过去（这里不关心）
  const fakeAgent = (parts: Partial<RemoteAgent>) => ({
    onMcpStatus: () => () => {},
    configureMcp: async () => [],
    setMcpRoots: () => {},
    ...parts,
  }) as unknown as RemoteAgent
  const agentResult: AgentResult = {
    skills: [],
    toolCalls: [{ toolName: 'deep_research', input: { topic: 'TTS' }, output: { title: '开源 TTS 调研' } }],
    displays: [],
    summary: '调研完成：主流路线有三种。',
  }

  it('在 Agent 进程中运行时，带上这一轮属于哪个会话的哪条回复', async () => {
    mocks.model = streamingModel([{ deltas: ['好的'] }])
    const run = vi.fn<RemoteAgent['run']>(async () => null)
    mocks.remote = { run } as unknown as RemoteAgent
    const chat = useChatStore()
    vi.spyOn(useMemoryStore(), 'recall').mockResolvedValue(null)

    await chat.sendMessage('你好')
    const tag = JSON.parse(run.mock.calls[0]![1]!.tag!) as unknown
    expect(tag).toEqual({ sessionId: chat.currentSession!.id, assistantIndex: 2 })
  })

  it('连上后接回刷新前的运行，接着完成那一轮回复；接不回来的打断', async () => {
    mocks.stored.set('chat/sessions', [{
      id: 's1',
      title: '调研',
      messages: [
        { role: 'system', content: '人设' },
        { role: 'user', content: '调研一下开源 TTS', images: [{ id: 'img-1', width: 1, height: 1 }] },
        // 刷新时正在执行工具：占位回复还没有文字
        { role: 'assistant', content: '', trace: { startedAt: 1, nodes: [] } },
      ],
      createdAt: 1,
      updatedAt: 1,
    }])
    const model = streamingModel([{ deltas: ['调研做好啦～'] }])
    mocks.model = model
    const attach = vi.fn<RemoteAgent['attach']>(async (_runId, task) => {
      task.setStatus?.('深度研究：阅读网页')
      // 刷新前已经附加过的图片会补发一次
      task.attachImages?.([{ id: 'img-1', width: 1, height: 1 }, { id: 'img-2', width: 2, height: 2 }])
      return agentResult
    })
    const cancel = vi.fn<RemoteAgent['cancel']>()
    const agent = fakeAgent({
      listRuns: async () => [
        { runId: 'run-1', mode: 'chat', tag: JSON.stringify({ sessionId: 's1', assistantIndex: 2 }), finished: false },
        { runId: 'run-2', mode: 'proactive', finished: false },
        { runId: 'run-3', mode: 'chat', tag: JSON.stringify({ sessionId: 'deleted', assistantIndex: 2 }), finished: true },
      ],
      attach,
      cancel,
    })
    mocks.remote = agent
    const chat = useChatStore()
    vi.spyOn(useMemoryStore(), 'recall').mockResolvedValue(null)

    for (const listener of mocks.connectListeners) listener(agent)
    const session = () => chat.sessions.find((item) => item.id === 's1')!
    await vi.waitFor(() => expect(session().messages[2]!.content).toBe('调研做好啦～'))

    expect(attach.mock.calls[0]![0]).toBe('run-1')
    expect(cancel.mock.calls.map(([runId]) => runId)).toEqual(['run-2', 'run-3'])
    // 没有新增消息：接着完成原来的那条回复，执行结果交给角色回复
    expect(session().messages).toHaveLength(3)
    expect(session().messages[2]).toMatchObject({ role: 'assistant', skills: [] })
    expect(session().messages[1]!.images).toEqual([{ id: 'img-1', width: 1, height: 1 }, { id: 'img-2', width: 2, height: 2 }])
    const latest = promptText(model.doStreamCalls[0]!.prompt.at(-1))
    expect(latest.startsWith('调研一下开源 TTS')).toBe(true)
    expect(latest).toContain('调研完成：主流路线有三种。')
  })

  it('只在第一次连上时找：之后断开重连时不重复接回', async () => {
    const listRuns = vi.fn<RemoteAgent['listRuns']>(async () => [])
    const agent = fakeAgent({ listRuns })
    useChatStore()
    for (const listener of mocks.connectListeners) listener(agent)
    for (const listener of mocks.connectListeners) listener(agent)
    await vi.waitFor(() => expect(listRuns).toHaveBeenCalledTimes(1))
  })
})
