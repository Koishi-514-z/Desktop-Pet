import type { AgentResult, AgentRunOptions, PermissionReply, PermissionRequest, UserInput } from '@/agent'
import type { CharacterTurn } from '@/character/types'
import type { RemoteAgent } from '@/host/remote'
import { MockLanguageModelV3 } from 'ai/test'
import type { Pinia } from 'pinia'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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
import { LONG_TOOL_DELAY } from '@/composables/long-tools'
import { buildRule } from '@/schedules/model'
import { useAgentStore } from '@/stores/agent'
import { useAudioStore } from '@/stores/audio'
import { useBackgroundTasksStore } from '@/stores/background-tasks'
import { useCharacterStore } from '@/stores/character'
import { useChatStore } from '@/stores/chat'
import { useLanguageStore } from '@/stores/language'
import { useMemoryStore } from '@/stores/memory'
import { useModelsStore } from '@/stores/models'
import { useSceneStore } from '@/stores/scene'
import { useSchedulesStore } from '@/stores/schedules'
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

let pinia: Pinia
beforeEach(() => {
  localStorage.clear()
  pinia = createPinia()
  setActivePinia(pinia)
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
// 执行 store 的 action 时，Pinia 会把它所属的 pinia 设为当前的：之前的 store 不能再响应 localStorage 的变化，
// 否则下一个测试会拿到上一个测试的 store
afterEach(() => {
  disposePinia(pinia)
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
    let decisions: (boolean | PermissionReply)[] = []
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
    expect(decisions).toEqual([{ allowed: true }, { allowed: false }])
    expect(chat.pendingPermission).toBeNull()
  })

  it('选了「始终允许」后，排在后面的同类请求直接通过', async () => {
    mocks.model = streamingModel([{ deltas: ['好了'] }])
    let decisions: (boolean | PermissionReply)[] = []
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
    expect(decisions).toEqual([{ allowed: true }, { allowed: true }, { allowed: true }])
    expect(useAgentStore().isAlwaysAllowed('screen-capture')).toBe(true)
  })

  it('打断时拒绝正在显示与排队的请求，这一轮之后才到的请求也直接拒绝', async () => {
    mocks.model = streamingModel([])
    let options: AgentRunOptions | undefined
    let decisions: (boolean | PermissionReply)[] = []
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
    expect(decisions).toEqual([{ allowed: false }, { allowed: false }])
    expect(chat.pendingPermission).toBeNull()
    expect(chat.queuedPermissionCount).toBe(0)

    // 不能中途取消的工具在打断之后才请求授权：不再显示卡片
    await expect(options!.requestPermission!(request('新建文件「c.txt」'))).resolves.toEqual({ allowed: false })
    expect(chat.pendingPermission).toBeNull()
  })

  it('拒绝时可以说明要怎么做（卡片上或者输入框中），说明随回应交给执行模块', async () => {
    mocks.model = streamingModel([{ deltas: ['好的'] }])
    let decisions: (boolean | PermissionReply)[] = []
    mocks.runAgent.mockImplementation(async ({ requestPermission }) => {
      decisions = await Promise.all([requestPermission!(request('覆盖「a.txt」')), requestPermission!(request('覆盖「b.txt」'))])
      return null
    })
    const chat = useChatStore()

    const reply = chat.sendMessage('改两个文件')
    await vi.waitFor(() => expect(chat.pendingPermission).not.toBeNull())
    chat.respondPermission('deny', '  别覆盖，另存一份  ')
    chat.respondPermission('deny', '   ')
    await reply
    expect(decisions).toEqual([{ allowed: false, feedback: '别覆盖，另存一份' }, { allowed: false }])
  })

  it('「始终允许」带有范围时只对这个范围：同一个文件夹中的文件不再询问，其他文件夹仍然询问', async () => {
    mocks.model = streamingModel([{ deltas: ['好了'] }])
    const write = (path: string): PermissionRequest => ({
      ...request(`写入「${path}」`),
      allowAlways: false,
      scope: { key: path.slice(0, path.lastIndexOf('\\')), label: '写入「项目」文件夹中的文件', match: 'folder' },
    })
    let decisions: (boolean | PermissionReply)[] = []
    mocks.runAgent.mockImplementation(async ({ requestPermission }) => {
      decisions = await Promise.all([
        requestPermission!(write('D:\\项目\\a.txt')),
        requestPermission!(write('D:\\项目\\src\\b.txt')),
        requestPermission!(write('D:\\其他\\c.txt')),
      ])
      return null
    })
    const chat = useChatStore()

    const reply = chat.sendMessage('改几个文件')
    await vi.waitFor(() => expect(chat.pendingPermission?.request.title).toBe('写入「D:\\项目\\a.txt」'))
    chat.respondPermission('always')
    // 子文件夹中的也算，直接轮到其他文件夹的
    expect(chat.pendingPermission?.request.title).toBe('写入「D:\\其他\\c.txt」')
    chat.respondPermission('deny')
    await reply

    expect(decisions).toEqual([{ allowed: true }, { allowed: true }, { allowed: false }])
    const agentStore = useAgentStore()
    // 不是整类始终允许
    expect(agentStore.isAlwaysAllowed('files-write')).toBe(false)
    expect(agentStore.alwaysAllowedScopes).toEqual([{ kind: 'files-write', key: 'D:\\项目', label: '写入「项目」文件夹中的文件', match: 'folder' }])
    expect(agentStore.listedPermissions.map((item) => item.label)).toEqual(['写入「项目」文件夹中的文件'])
    agentStore.listedPermissions[0]!.revoke()
    expect(agentStore.alwaysAllowedScopes).toEqual([])
  })

  it('这一轮结束时还在等待的请求视为拒绝', async () => {
    mocks.model = streamingModel([{ deltas: ['好的'] }])
    let pending: Promise<boolean | PermissionReply> | undefined
    mocks.runAgent.mockImplementation(async ({ requestPermission }) => {
      pending = requestPermission!(request('新建文件「a.txt」'))
      return null
    })
    const chat = useChatStore()

    await chat.sendMessage('写个文件')
    await expect(pending).resolves.toEqual({ allowed: false })
    expect(chat.pendingPermission).toBeNull()
  })
})

describe('执行中补充消息', () => {
  const done: AgentResult = { skills: [], toolCalls: [], displays: [], summary: '保存好了' }

  it('执行工具时补充的消息交给工具执行阶段，送达后显示在用户消息下方，也交给角色扮演阶段', async () => {
    const model = streamingModel([{ deltas: ['存到下载里了'] }])
    mocks.model = model
    let taken: UserInput[] = []
    mocks.runAgent.mockImplementation(async ({ userInput, onEvent }) => {
      await vi.waitFor(() => expect(userInput?.size).toBe(1))
      taken = userInput!.take()
      onEvent?.({ type: 'user-input', inputs: taken })
      return done
    })
    const chat = useChatStore()
    expect(chat.canSteer).toBe(false)

    const reply = chat.sendMessage('把这张图存到桌面')
    await vi.waitFor(() => expect(mocks.runAgent).toHaveBeenCalled())
    expect(chat.canSteer).toBe(true)
    // 先读一次，确认补充后会跟着更新
    expect(chat.pendingSupplements).toBe(0)
    expect(chat.steer('   ')).toBe(false)
    expect(chat.steer('  等等，放到下载里  ')).toBe(true)
    expect(chat.pendingSupplements).toBe(1)
    await reply

    expect(taken.map((input) => input.text)).toEqual(['等等，放到下载里'])
    expect(chat.visibleMessages[0]!.supplements).toEqual([{ id: taken[0]!.id, text: '等等，放到下载里', status: 'delivered' }])
    expect(chat.canSteer).toBe(false)
    expect(chat.pendingSupplements).toBe(0)
    expect(promptText(model.doStreamCalls[0]!.prompt.at(-1))).toContain('把这张图存到桌面\n\n（执行过程中补充）等等，放到下载里')
    expect(mocks.runAgent).toHaveBeenCalledTimes(1)
  })

  it('工具执行阶段没有取走的补充消息，在这一轮回复之后作为下一条消息发送', async () => {
    mocks.model = streamingModel([{ deltas: ['存到桌面了'] }, { deltas: ['好的'] }])
    let finish!: () => void
    mocks.runAgent.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(done)
    }))
    const chat = useChatStore()

    const reply = chat.sendMessage('把这张图存到桌面')
    await vi.waitFor(() => expect(mocks.runAgent).toHaveBeenCalled())
    chat.steer('也存一份到下载里')
    finish()
    await reply
    await vi.waitFor(() => expect(chat.visibleMessages.map((message) => message.content)).toEqual(['把这张图存到桌面', '存到桌面了', '也存一份到下载里', '好的']))

    expect(chat.visibleMessages[0]!.supplements).toBeUndefined()
    expect(mocks.runAgent).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(mocks.runAgent.mock.calls[1]![0].messages.at(-1))).toContain('也存一份到下载里')
  })

  it('被打断时没有送达的补充消息标为没有送达，不再发送；打断后不能再补充', async () => {
    mocks.runAgent.mockImplementation(({ abortSignal }) => new Promise((_, reject) => {
      abortSignal?.addEventListener('abort', () => reject(abortSignal.reason))
    }))
    mocks.model = streamingModel([])
    const chat = useChatStore()

    const reply = chat.sendMessage('把这张图存到桌面')
    await vi.waitFor(() => expect(mocks.runAgent).toHaveBeenCalled())
    chat.steer('放到下载里')
    chat.interrupt()
    expect(chat.canSteer).toBe(false)
    expect(chat.steer('还有一件事')).toBe(false)
    await reply

    expect(chat.visibleMessages[0]!.supplements).toMatchObject([{ text: '放到下载里', status: 'dropped' }])
    expect(mocks.runAgent).toHaveBeenCalledTimes(1)
  })

  it('划词工具栏直接调用工具时不能补充', async () => {
    mocks.model = streamingModel([{ deltas: ['翻译好了'] }])
    let steerable: boolean | undefined
    mocks.runAgent.mockImplementation(async ({ userInput }) => {
      steerable = useChatStore().canSteer
      expect(userInput).toBeUndefined()
      return done
    })
    const chat = useChatStore()
    await chat.sendMessage('翻译这段话', { directCall: { skillId: 'selection', toolName: 'translate', input: {} } } as never)
    expect(steerable).toBe(false)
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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

describe('后台任务', () => {
  const researched: AgentResult = {
    skills: [],
    toolCalls: [{ toolName: 'deep_research', input: { topic: '开源 TTS' }, output: { title: '开源 TTS 调研' } }],
    displays: [{ title: '开源 TTS 调研', content: '# 报告' }],
    summary: '主流路线有三种。',
  }

  /** 一次由测试控制的运行：开始执行工具后等测试给出结果；被打断时出错 */
  function controlledRun(toolName = 'deep_research') {
    const { promise, resolve, reject } = deferred<AgentResult | null>()
    const run = { options: undefined as AgentRunOptions | undefined, finish: resolve, fail: (message: string) => reject(new Error(message)) }
    mocks.runAgent.mockImplementationOnce((options) => {
      run.options = options
      options.onEvent?.({ type: 'step-start' })
      options.onEvent?.({ type: 'tool-call', toolCallId: 'call-1', toolName, input: { topic: '开源 TTS' } })
      options.abortSignal?.addEventListener('abort', () => reject(options.abortSignal!.reason))
      return promise
    })
    return run
  }

  const tasks = () => useBackgroundTasksStore().tasks
  const last = <T>(items: T[]) => items.at(-1)!
  const latestPrompt = (model: MockLanguageModelV3) => promptText(last(model.doStreamCalls).prompt.at(-1))

  function setup(replies: string[]) {
    const model = streamingModel(replies.map((text) => ({ deltas: [text] })))
    mocks.model = model
    const chat = useChatStore()
    vi.spyOn(useMemoryStore(), 'recall').mockResolvedValue(null)
    useSceneStore().interactiveAreaState.visible = true
    return { model, chat }
  }

  // 角色状态的 store 建立 1 秒后会检查是否需要推导，前面的测试留下的这些计时器用的是真实的时钟：先等它们结束
  beforeAll(() => new Promise((resolve) => setTimeout(resolve, 1200)))

  // 汇报前要先安静一会儿（REPORT_QUIET）。waitFor 每隔真实的 50ms 才推进一次假时钟，机器忙时 1 秒内推进不了那么多，
  // 所以先明确地推进过去
  async function untilReported(check: () => void) {
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(check)
  }

  // waitFor 使用假时钟时每次检查会推进时间
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('要运行很久的工具执行了一会儿还没结束时转到后台：先答应下来，接着可以聊天，做完后主动汇报', async () => {
    const { model, chat } = setup(['我去查，弄好了告诉你', '你好呀', '调研做好啦'])
    const run = controlledRun()

    const reply = chat.sendMessage('调研一下开源 TTS')
    await vi.waitFor(() => expect(run.options).toBeDefined())
    run.options!.setStatus?.('深度研究：阅读网页')
    expect(chat.agentStatus).toBe('深度研究：阅读网页')
    expect(tasks()).toEqual([])
    await vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY)

    // 先答应下来
    await expect(reply).resolves.toBe('我去查，弄好了告诉你')
    expect(chat.isStreaming).toBe(false)
    expect(chat.agentStatus).toBe('')
    const handoff = latestPrompt(model)
    expect(handoff).toContain('用户的请求「调研一下开源 TTS」你已经开始做了（目前的进度：深度研究：阅读网页）')
    expect(handoff).not.toContain('# 你正在做的其他事')
    const answer = chat.visibleMessages[1]!
    expect(answer).toMatchObject({ content: '我去查，弄好了告诉你', background: { title: '调研一下开源 TTS', status: 'running' } })
    // 执行过程还在继续
    expect(answer.trace!.endedAt).toBeUndefined()
    expect(run.options!.abortSignal!.aborted).toBe(false)
    run.options!.setStatus?.('深度研究：撰写报告')
    expect(chat.agentStatus).toBe('')
    expect(tasks()).toMatchObject([{ title: '调研一下开源 TTS', progress: '深度研究：撰写报告', status: 'running', steerable: true }])

    // 接着聊天：模型知道有事情在后台做，并且可以管理它
    await expect(chat.sendMessage('你好')).resolves.toBe('你好呀')
    expect(latestPrompt(model)).toMatch(/# 你正在做的其他事[\s\S]*「调研一下开源 TTS」：已经做了 \d+秒，目前的进度：深度研究：撰写报告/)
    const chatRun = last(mocks.runAgent.mock.calls)[0]
    expect(chatRun.skills.map((skill) => skill.id)).toContain('background')
    expect(JSON.stringify(chatRun.messages)).toContain('「调研一下开源 TTS」这件事正在后台进行，还没有结果')
    expect(run.options!.skills.map((skill) => skill.id)).not.toContain('background')

    // 做完后汇报
    run.finish(researched)
    await untilReported(() => expect(last(chat.visibleMessages).content).toBe('调研做好啦'))
    expect(chat.visibleMessages.map((message) => message.content)).toEqual(['调研一下开源 TTS', '我去查，弄好了告诉你', '你好', '你好呀', '调研做好啦'])
    expect(last(chat.visibleMessages)).toMatchObject({ displays: researched.displays, skills: [] })
    expect(last(chat.visibleMessages).trace).toBeUndefined()
    expect(answer.background).toMatchObject({ status: 'done', endedAt: expect.any(Number) as number })
    expect(answer.trace!.endedAt).toBeDefined()
    const report = latestPrompt(model)
    expect(report).toContain('你之前答应用户去做的「调研一下开源 TTS」做完了')
    expect(report).toContain('用户之前请你做「调研一下开源 TTS」')
    expect(report).toContain('主流路线有三种。')
    expect(report).not.toContain('# 你正在做的其他事')
    await vi.waitFor(() => expect(tasks()).toEqual([]))
  })

  it('很快就结束（如没有配置搜索服务）的不转到后台；其他工具不会自动转', async () => {
    const { chat } = setup(['还没有配置搜索服务', '写好了'])
    const failing = controlledRun()
    const reply = chat.sendMessage('调研一下开源 TTS')
    await vi.waitFor(() => expect(failing.options).toBeDefined())
    await vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY - 500)
    failing.options!.onEvent!({ type: 'tool-result', toolCallId: 'call-1', record: { toolName: 'deep_research', input: {}, error: '还没有配置' } })
    await vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY)
    expect(tasks()).toEqual([])
    failing.finish({ ...researched, displays: [] })
    await expect(reply).resolves.toBe('还没有配置搜索服务')

    const writing = controlledRun('write_file')
    const second = chat.sendMessage('写个文件')
    await vi.waitFor(() => expect(writing.options).toBeDefined())
    await vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY * 3)
    expect(tasks()).toEqual([])
    expect(chat.canMoveToBackground).toBe(true)
    writing.finish({ ...researched, displays: [] })
    await expect(second).resolves.toBe('写好了')
    expect(chat.canMoveToBackground).toBe(false)
    expect(chat.visibleMessages.every((message) => !message.background)).toBe(true)
  })

  it('工具在等用户授权时不转到后台，授权后再过一会儿才转；之后的授权请求注明是哪个任务，等得更久', async () => {
    const { chat } = setup(['我来改', '改好了'])
    const run = controlledRun('run_coding_task')
    const reply = chat.sendMessage('修一下项目里的测试')
    await vi.waitFor(() => expect(run.options).toBeDefined())
    const first = run.options!.requestPermission!({ kind: 'coding:edit', title: '修改文件', reason: '' })
    expect(chat.pendingPermission).toMatchObject({ request: { title: '修改文件' }, task: null })
    await vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY * 5)
    expect(tasks()).toEqual([])

    chat.respondPermission('once')
    await expect(first).resolves.toEqual({ allowed: true })
    await vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY)
    await expect(reply).resolves.toBe('我来改')
    expect(tasks()).toHaveLength(1)

    const second = run.options!.requestPermission!({ kind: 'coding:execute:npm', title: '运行 npm', reason: '' })
    expect(chat.pendingPermission).toMatchObject({ request: { title: '运行 npm' }, task: { title: '修一下项目里的测试' } })
    // 前台的 2 分钟早就过了
    await vi.advanceTimersByTimeAsync(29 * 60 * 1000)
    expect(chat.pendingPermission).not.toBeNull()
    await vi.advanceTimersByTimeAsync(60 * 1000)
    await expect(second).resolves.toEqual({ allowed: false })
    run.finish({ ...researched, displays: [] })
    await untilReported(() => expect(last(chat.visibleMessages).content).toBe('改好了'))
  })

  it('用户可以把其他任务转到后台；打断对话不影响后台任务，补充的要求交给它，没赶上的在汇报之后作为下一条消息发送', async () => {
    const { chat } = setup(['我先去弄', '弄好了', '好，再改'])
    const run = controlledRun('write_file')
    const reply = chat.sendMessage('整理一下下载文件夹')
    await vi.waitFor(() => expect(chat.canMoveToBackground).toBe(true))
    expect(chat.moveToBackground()).toBe(true)
    expect(chat.canSteer).toBe(false)
    expect(chat.moveToBackground()).toBe(false)
    await reply

    chat.interrupt()
    expect(run.options!.abortSignal!.aborted).toBe(false)
    const store = useBackgroundTasksStore()
    const { id } = store.tasks[0]!
    expect(store.steer(id, '图片单独放')).toBe(true)
    run.options!.onEvent!({ type: 'user-input', inputs: run.options!.userInput!.take() })
    expect(store.steer(id, '顺便删掉空文件夹')).toBe(true)
    expect(chat.visibleMessages[0]!.supplements).toMatchObject([{ text: '图片单独放', status: 'delivered' }, { text: '顺便删掉空文件夹', status: 'pending' }])

    run.finish({ ...researched, displays: [] })
    await untilReported(() => expect(chat.visibleMessages.map((message) => message.content)).toEqual(['整理一下下载文件夹', '我先去弄', '弄好了', '顺便删掉空文件夹', '好，再改']))
    expect(chat.visibleMessages[0]!.supplements).toHaveLength(1)
  })

  it('答应的话还没说完就被打断：任务照常在后台进行', async () => {
    const model = streamingModel([{ deltas: ['我去'], hang: true }, { deltas: ['调研做好啦'] }])
    const { chat } = setup([])
    mocks.model = model
    const run = controlledRun()
    const reply = chat.sendMessage('调研一下开源 TTS')
    await vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)
    expect(last(chat.visibleMessages).content).toBe('我去')
    chat.interrupt()
    await reply
    expect(run.options!.abortSignal!.aborted).toBe(false)
    expect(chat.visibleMessages[1]).toMatchObject({ interrupted: true, background: { status: 'running' } })
    expect(chat.visibleMessages[1]!.trace!.endedAt).toBeUndefined()

    run.finish(researched)
    await untilReported(() => expect(last(chat.visibleMessages).content).toBe('调研做好啦'))
  })

  it('停止后台任务：不汇报，还没送达的补充标为没有送达，之后的回复知道它没有做完', async () => {
    const { model, chat } = setup(['我去查', '嗯嗯'])
    const run = controlledRun()
    await Promise.all([chat.sendMessage('调研一下开源 TTS'), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
    expect(tasks()).toHaveLength(1)
    const store = useBackgroundTasksStore()
    store.steer(tasks()[0]!.id, '只看中文的')
    expect(store.stop(tasks()[0]!.id)).toBe(true)
    expect(run.options!.abortSignal!.aborted).toBe(true)
    await vi.waitFor(() => expect(tasks()).toEqual([]))
    expect(chat.visibleMessages[1]!.background).toMatchObject({ status: 'stopped' })
    expect(chat.visibleMessages[1]!.trace!.endedAt).toBeDefined()
    expect(chat.visibleMessages[0]!.supplements).toMatchObject([{ status: 'dropped' }])
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(model.doStreamCalls).toHaveLength(1)

    await chat.sendMessage('刚才那个呢')
    expect(latestPrompt(model)).toContain('「调研一下开源 TTS」被用户停止了，没有做完')
    expect(last(mocks.runAgent.mock.calls)[0].skills.map((skill) => skill.id)).not.toContain('background')
  })

  it('后台任务出错时也会汇报；汇报时模型请求失败，保留执行阶段的总结', async () => {
    const { model, chat } = setup(['我去查', '出了点问题', '我再去查'])
    const failing = controlledRun()
    await Promise.all([chat.sendMessage('调研一下开源 TTS'), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
    failing.fail('连不上搜索服务')
    await untilReported(() => expect(last(chat.visibleMessages).content).toBe('出了点问题'))
    expect(latestPrompt(model)).toContain('「调研一下开源 TTS」没有做成')
    expect(latestPrompt(model)).toContain('执行过程出错：连不上搜索服务')
    expect(chat.visibleMessages[1]).toMatchObject({ background: { status: 'failed' }, trace: { error: '连不上搜索服务' } })

    const run = controlledRun()
    await Promise.all([chat.sendMessage('再调研一次'), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
    const onError = vi.fn<() => Promise<void>>(async () => {})
    chat.onError(onError)
    // 没有更多预设的回复：模型请求失败
    run.finish({ ...researched, displays: [] })
    await untilReported(() => expect(onError).toHaveBeenCalled())
    expect(last(chat.visibleMessages).content).toBe('主流路线有三种。')
  })

  it('汇报前等对话安静下来：正在回复、说话时不插话', async () => {
    const { model, chat } = setup(['我去查', '调研做好啦'])
    const run = controlledRun()
    await Promise.all([chat.sendMessage('调研一下开源 TTS'), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
    const audio = useAudioStore()
    audio.speechPending = true
    run.finish(researched)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(model.doStreamCalls).toHaveLength(1)
    expect(tasks()).toMatchObject([{ status: 'done', steerable: false }])

    // 两句话之间的空档不算
    audio.speechPending = false
    await vi.advanceTimersByTimeAsync(300)
    audio.isPlaying = true
    await vi.advanceTimersByTimeAsync(5000)
    expect(model.doStreamCalls).toHaveLength(1)
    audio.isPlaying = false
    await untilReported(() => expect(last(chat.visibleMessages).content).toBe('调研做好啦'))
  })

  it('汇报到任务所在的会话：打开着对话面板时不切换，任务栏留着提示；只能看到字幕时切换过去', async () => {
    const { chat } = setup(['我去查', '调研做好啦', '再去查', '又做好啦'])
    const start = async (text: string) => {
      const run = controlledRun()
      await Promise.all([chat.sendMessage(text), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
      return { run, session: chat.currentSession! }
    }
    const first = await start('调研一下开源 TTS')
    const other = chat.createNewSession()
    first.run.finish(researched)
    await untilReported(() => expect(last(first.session.messages).content).toBe('调研做好啦'))
    expect(chat.currentSessionId).toBe(other)
    expect(chat.currentSession!.messages).toHaveLength(1)
    expect(chat.replyingSessionId).toBe(first.session.id)
    expect(tasks()).toMatchObject([{ status: 'done', sessionId: first.session.id }])
    chat.switchSession(first.session.id)
    await vi.waitFor(() => expect(tasks()).toEqual([]))

    const second = await start('再调研一次')
    chat.switchSession(other)
    useSceneStore().interactiveAreaState.visible = false
    second.run.finish(researched)
    await untilReported(() => expect(last(second.session.messages).content).toBe('又做好啦'))
    expect(chat.currentSessionId).toBe(second.session.id)
    await vi.waitFor(() => expect(tasks()).toEqual([]))
  })

  it('清空或删除会话时停止其中的任务，不再汇报', async () => {
    const { model, chat } = setup(['我去查', '我也去查'])
    const first = controlledRun()
    await Promise.all([chat.sendMessage('调研一下开源 TTS'), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
    chat.clearMessages()
    expect(first.options!.abortSignal!.aborted).toBe(true)
    expect(tasks()).toEqual([])

    const second = controlledRun()
    await Promise.all([chat.sendMessage('调研一下笔记软件'), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
    // 已经有结果、等着汇报时删掉会话
    useAudioStore().speechPending = true
    second.finish(researched)
    await vi.advanceTimersByTimeAsync(100)
    chat.removeSession(chat.currentSessionId)
    useAudioStore().speechPending = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(tasks()).toEqual([])
    expect(model.doStreamCalls).toHaveLength(2)
    expect(chat.sessions).toEqual([])
  })

  it('后台最多同时进行 3 个任务，再多的留在前台', async () => {
    const { chat } = setup(['一', '二', '三', '四'])
    const runs = []
    for (const text of ['调研 A', '调研 B', '调研 C']) {
      runs.push(controlledRun())
      await Promise.all([chat.sendMessage(text), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
    }
    expect(tasks()).toHaveLength(3)

    const fourth = controlledRun()
    const reply = chat.sendMessage('调研 D')
    await vi.waitFor(() => expect(fourth.options).toBeDefined())
    await vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY * 2)
    expect(tasks()).toHaveLength(3)
    expect(chat.canMoveToBackground).toBe(false)
    fourth.finish({ ...researched, displays: [] })
    await expect(reply).resolves.toBe('四')
  })

  describe('界面刷新后', () => {
    const storeSession = () => mocks.stored.set('chat/sessions', [{
      id: 's1',
      title: '调研',
      messages: [
        { role: 'system', content: '人设' },
        { role: 'user', content: '调研一下开源 TTS' },
        {
          role: 'assistant',
          content: '我去查，弄好了告诉你',
          trace: { startedAt: 1000, nodes: [{ kind: 'step', status: 'running', startedAt: 2000, tools: [{ id: 'call-1', name: 'deep_research', status: 'running', startedAt: 3000 }] }] },
          background: { id: 'task-1', title: '调研一下开源 TTS', status: 'running', startedAt: 1000 },
        },
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好呀' },
      ],
      createdAt: 1,
      updatedAt: 1,
    }])
    const session = (chat: ReturnType<typeof useChatStore>) => chat.sessions.find((item) => item.id === 's1')!

    it('接回还在进行的后台任务，做完后照常汇报', async () => {
      storeSession()
      const { promise, resolve } = deferred<AgentResult | null>()
      const attach = vi.fn<RemoteAgent['attach']>(async (_runId, task) => {
        task.setStatus?.('深度研究：撰写报告')
        return promise
      })
      const cancel = vi.fn<RemoteAgent['cancel']>()
      const agent = {
        onMcpStatus: () => () => {},
        configureMcp: async () => [],
        setMcpRoots: () => {},
        listRuns: async () => [{ runId: 'run-1', mode: 'chat', tag: JSON.stringify({ sessionId: 's1', assistantIndex: 2 }), finished: false }],
        attach,
        cancel,
      } as unknown as RemoteAgent
      mocks.remote = agent
      const { chat } = setup(['调研做好啦'])
      for (const listener of mocks.connectListeners) listener(agent)

      await vi.waitFor(() => expect(tasks()).toMatchObject([{ id: 'task-1', title: '调研一下开源 TTS', startedAt: 1000, progress: '深度研究：撰写报告' }]))
      expect(session(chat).messages[2]).toMatchObject({ content: '我去查，弄好了告诉你', background: { status: 'running' } })
      // 不占用对话：没有在生成回复
      expect(chat.isStreaming).toBe(false)
      expect(cancel).not.toHaveBeenCalled()

      resolve(researched)
      await untilReported(() => expect(last(session(chat).messages).content).toBe('调研做好啦'))
      expect(session(chat).messages[2]!.background).toMatchObject({ id: 'task-1', status: 'done' })
    })

    it('接不回来的标为没有做完，之后的回复知道', async () => {
      storeSession()
      localStorage.setItem('chat/currentSessionId', 's1')
      const { model, chat } = setup(['没做完呢'])
      await vi.waitFor(() => expect(session(chat).messages[2]!.background).toMatchObject({ status: 'lost', endedAt: 3000 }))
      expect(session(chat).messages[2]!.trace).toMatchObject({ endedAt: 3000 })
      await chat.sendMessage('调研好了吗')
      expect(latestPrompt(model)).toContain('「调研一下开源 TTS」因为应用关闭或重启中断了，没有做完')
    })
  })

  describe('定时任务', () => {
    const MINUTE = 60_000
    const sessionOf = (chat: ReturnType<typeof useChatStore>, id: string) => {
      const { sessionId } = useSchedulesStore().find(id)!
      return chat.sessions.find((session) => session.id === sessionId)!
    }
    const addSchedule = (title = '整理新闻', prompt = '整理今天的 AI 新闻') =>
      useSchedulesStore().create({ title, prompt, rule: buildRule({ repeat: 'daily', time: '09:00' }) }).id

    it('到时间后在自己的会话中后台运行，做完后汇报；下一次沿用这个会话，并附上上一次的结果', async () => {
      vi.setSystemTime(new Date('2026-12-12T08:58'))
      const { model, chat } = setup(['你好呀', '新闻整理好啦', '今天的也整理好啦'])
      const id = addSchedule()
      await chat.sendMessage('你好')
      const current = chat.currentSessionId

      const run = controlledRun()
      await vi.advanceTimersByTimeAsync(2 * MINUTE)
      const { options } = run
      expect(options!.messages).toEqual([{ role: 'user', content: '整理今天的 AI 新闻' }])
      expect(await options!.background).toContain('定时任务「整理新闻」（每天 09:00）')
      expect(await options!.background).not.toContain('上一次的结果')
      expect(options!.skills.map((skill) => skill.id)).not.toContain('schedules')
      expect(options!.askUser).toBeUndefined()
      expect(options!.requestPermission).toBeDefined()

      // 不影响正在聊的会话
      expect(chat.currentSessionId).toBe(current)
      expect(chat.isStreaming).toBe(false)
      const session = sessionOf(chat, id)
      expect(session.title).toBe('整理新闻')
      expect(session.messages[1]).toMatchObject({ content: '整理今天的 AI 新闻', scheduled: { id, title: '整理新闻' } })
      expect(tasks()).toMatchObject([{ title: '整理新闻', sessionId: session.id, status: 'running' }])
      expect(useSchedulesStore().find(id)!.lastRun!.status).toBe('running')

      run.finish(researched)
      await untilReported(() => expect(last(session.messages).content).toBe('新闻整理好啦'))
      expect(latestPrompt(model)).toContain('用户设定的定时任务「整理新闻」到时间后你去做了，现在做完了')
      expect(latestPrompt(model)).toContain('主流路线有三种。')
      expect(session.messages[2]).toMatchObject({ content: '', background: { title: '整理新闻', status: 'done' } })
      expect(last(session.messages).displays).toEqual(researched.displays)
      expect(useSchedulesStore().find(id)).toMatchObject({ lastRun: { status: 'done' }, lastResult: { summary: '主流路线有三种。' } })

      const second = controlledRun()
      await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE)
      expect(await second.options!.background).toMatch(/上一次的结果[\s\S]*主流路线有三种。/)
      second.finish({ ...researched, displays: [] })
      await untilReported(() => expect(last(session.messages).content).toBe('今天的也整理好啦'))
      expect(sessionOf(chat, id)).toBe(session)
    })

    it('没有需要动手做的事时，直接照着说', async () => {
      const { model, chat } = setup(['早安呀'])
      const id = addSchedule('早安', '跟我说句早安')
      mocks.runAgent.mockResolvedValueOnce(null)
      useSchedulesStore().runNow(id)
      await vi.advanceTimersByTimeAsync(100)
      await untilReported(() => expect(last(sessionOf(chat, id).messages).content).toBe('早安呀'))
      expect(latestPrompt(model)).toContain('用户希望你这时候：跟我说句早安')
      expect(latestPrompt(model)).not.toContain('本轮技能执行结果')
      expect(sessionOf(chat, id).messages[2]!.trace).toBeUndefined()
    })

    it('等正在生成的回复结束、后台有空位再开始；还没做完时不重复开始', async () => {
      const { chat } = setup(['一', '二', '三', '调研 A 好啦', '调研 B 好啦'])
      const runs = []
      for (const text of ['调研 A', '调研 B', '调研 C']) {
        runs.push(controlledRun())
        await Promise.all([chat.sendMessage(text), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
      }
      const id = addSchedule()
      const scheduled = controlledRun()
      const store = useSchedulesStore()
      store.runNow(id)
      store.runNow(id)
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(store.find(id)!.lastRun!.status).toBe('waiting')
      expect(scheduled.options).toBeUndefined()

      runs[0]!.finish(researched)
      await vi.advanceTimersByTimeAsync(5000)
      expect(scheduled.options).toBeDefined()
      expect(store.find(id)!.lastRun!.status).toBe('running')
      expect(tasks().filter((task) => task.title === '整理新闻')).toHaveLength(1)

      // 后台空出位置后，也不会把正在做的再开始一次
      runs[1]!.finish(researched)
      await vi.advanceTimersByTimeAsync(5000)
      store.runNow(id)
      await vi.advanceTimersByTimeAsync(1000)
      expect(mocks.runAgent).toHaveBeenCalledTimes(4)
    })

    it('等回复结束的时候后台又满了：继续等', async () => {
      const { chat } = setup(['一', '二', '三', 'A 好啦'])
      const runs = []
      for (const text of ['调研 A', '调研 B']) {
        runs.push(controlledRun())
        await Promise.all([chat.sendMessage(text), vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY + 1000)])
      }
      // 第三个正在前台执行时到了时间，它随后转到后台，占了最后一个位置
      controlledRun()
      const reply = chat.sendMessage('调研 C')
      await vi.advanceTimersByTimeAsync(1000)
      const id = addSchedule()
      const scheduled = controlledRun()
      useSchedulesStore().runNow(id)
      await vi.advanceTimersByTimeAsync(LONG_TOOL_DELAY)
      await reply
      await vi.advanceTimersByTimeAsync(1000)
      expect(tasks().filter((task) => task.status === 'running')).toHaveLength(3)
      expect(scheduled.options).toBeUndefined()

      runs[0]!.finish(researched)
      await vi.advanceTimersByTimeAsync(5000)
      expect(scheduled.options).toBeDefined()
    })

    it('不能运行时记下原因；停止、删掉会话后可以再运行，另建会话', async () => {
      const { model, chat } = setup([])
      const id = addSchedule()
      const store = useSchedulesStore()
      useAgentStore().enabled = false
      store.runNow(id)
      await vi.advanceTimersByTimeAsync(100)
      expect(store.find(id)!.lastRun).toMatchObject({ status: 'failed', error: expect.stringContaining('总开关') })
      expect(mocks.runAgent).not.toHaveBeenCalled()

      useAgentStore().enabled = true
      const first = controlledRun()
      store.runNow(id)
      await vi.advanceTimersByTimeAsync(100)
      const { id: oldSession } = sessionOf(chat, id)
      chat.removeSession(oldSession)
      await vi.advanceTimersByTimeAsync(100)
      expect(first.options!.abortSignal!.aborted).toBe(true)
      expect(store.find(id)!.lastRun!.status).toBe('stopped')
      expect(tasks()).toEqual([])

      controlledRun()
      store.runNow(id)
      await vi.advanceTimersByTimeAsync(100)
      expect(store.find(id)!.lastRun!.status).toBe('running')
      expect(sessionOf(chat, id).id).not.toBe(oldSession)
      expect(model.doStreamCalls).toHaveLength(0)
    })

    it('界面刷新后接不回来的，定时任务上也标为没有做完', async () => {
      localStorage.setItem('schedules/items', JSON.stringify([{
        id: 's', title: '整理新闻', prompt: '整理', rule: buildRule({ repeat: 'daily', time: '09:00' }), enabled: true, nextAt: Date.now() + 60 * MINUTE, createdAt: 0, updatedAt: 0, lastRun: { at: 1, status: 'running' },
      }]))
      setup([])
      await vi.advanceTimersByTimeAsync(100)
      expect(useSchedulesStore().find('s')!.lastRun).toEqual({ at: 1, status: 'lost' })
    })
  })
})
