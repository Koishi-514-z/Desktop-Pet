import type { LanguageModel, ModelMessage } from 'ai'
import type { AgentEvent, AgentResult, DirectToolCall, PermissionRequest, Skill, ToolDisplay, UserQuestion } from '@/agent'
import type { AgentTrace } from '@/agent/trace'
import type { CharacterScene, CharacterTurn } from '@/character/types'
import type { RecalledMemory, RememberedMemory } from '@/memory/types'
import type { RemoteAgent } from '@/host/remote'
import type { AgentTask } from '@/host/runner'
import type { CharacterReading } from '@/stores/character'
import type { DueReminder } from '@/stores/reminders'
import type { AudioRef } from '@/utils/audios'
import type { ImageRef } from '@/utils/images'
import { useLocalStorage } from '@vueuse/core'
import { streamText } from 'ai'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { buildAgentContextPrompt, buildEventMessage } from '@/agent'
import { buildToolLog, trimDialog } from '@/agent/compact'
import { appendToolLog, TURN_CONTEXT_NOTE, withTurnContext } from '@/agent/prompts'
import { imageMarkers, MAX_IMAGES } from '@/agent/skills/image'
import { attachQuote, MAX_TEXT_LENGTH } from '@/agent/skills/selection'
import { applyAgentEvent, createTrace, finishTrace, hasExecution, startReply } from '@/agent/trace'
import { errorMessage, formatDateTime, truncate } from '@/agent/utils'
import { extractEmotionTags } from '@/utils/emotion-tags'
import { stripReplyTags } from '@/utils/motion-tags'
import { useIndexedDBStorage } from '@/composables/storage'
import { cancelAgentRun, resumeAgentTask, runAgentTask } from '@/host/runner'
import { onSidecarConnect } from '@/host/sidecar'
import { useAgentStore } from '@/stores/agent'
import { useCharacterStore } from '@/stores/character'
import { useCodingStore } from '@/stores/coding'
import { useLanguageStore } from '@/stores/language'
import { usePersonaStore } from '@/stores/persona'
import { useProvidersStore } from '@/stores/providers'
import { useRemindersStore } from '@/stores/reminders'
import { useSceneStore } from '@/stores/scene'
import { useMemoryStore } from '@/stores/memory'
import { useModelsStore } from '@/stores/models'
import { addHook } from '@/utils/hooks'
import { audioMarkers, deleteAudios, MAX_AUDIOS } from '@/utils/audios'
import type { DocumentRef } from '@/utils/documents'
import { deleteDocuments, documentMarkers, MAX_DOCUMENTS } from '@/utils/documents'
import { deleteImages } from '@/utils/images'
import { resolveLanguageModel, toModelSpec } from '@/utils/llm'
import { toMemoryDialog } from '@/memory/writer'
import { createBatchId } from '@/memory/api'
import { MEMORY_SKILL_ID } from '@/agent/skills/memory'

// 本地持久化的对话消息（结构子集，调用 AI SDK 时再断言为 ModelMessage）
export interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  // assistant 消息：去掉情绪标签、动作标签后的文字，用于显示、复制、整理记忆等
  content: string
  // assistant 消息：模型输出的原文，带着情绪标签（如 [happy]、[short pause]）与动作标签（如 {nod, smile}）。
  // 只在角色扮演阶段的对话历史中使用，让模型照着之前带标签的说法继续；以前的消息没有这个字段，用 content
  rawContent?: string
  // 不在界面上展示的消息，如触发桌宠主动说话的系统事件
  hidden?: boolean
  // assistant 消息：生成该回复时从长期记忆中想起的事情
  memories?: RecalledMemory[]
  // assistant 消息：这一轮对话后记住的事情（新增或更新的记忆）
  remembered?: RememberedMemory[]
  // assistant 消息：这一轮记忆变动的批次，用于撤销
  rememberedBatch?: string
  // assistant 消息：生成该回复时使用的技能 id
  skills?: string[]
  // assistant 消息：技能产出的、需要完整展示的结果卡片（如译文）
  displays?: ToolDisplay[]
  // assistant 消息：Agent 的执行过程（意图识别、每一轮的工具调用、生成回复），普通闲聊时没有
  trace?: AgentTrace
  // assistant 消息：这一轮工具调用的紧凑记录（工具、关键参数与简短的结果），
  // 追问时交给意图识别与工具执行阶段，不交给角色扮演阶段
  toolLog?: string
  // assistant 消息：桌宠主动说的话，trigger 为时机的名称（如「午饭时间」）
  proactive?: { trigger: string }
  // assistant 消息：这轮回复被用户打断了，content 为打断前已经生成的部分
  interrupted?: boolean
  // user 消息：附带的划词内容
  quote?: string
  // user 消息：附带的图片（数据保存在 IndexedDB 中）
  images?: ImageRef[]
  // user 消息：附带的音频文件（数据保存在 IndexedDB 中，见 utils/audios.ts）
  audios?: AudioRef[]
  // user 消息：附带的文档（Word、PowerPoint、Excel、PDF，数据保存在 IndexedDB 中，见 utils/documents.ts）
  documents?: DocumentRef[]
  // user 消息：用户在输入框旁指定的技能 id（如 web、research），这一轮一定会用它们
  requestedSkills?: string[]
  // assistant 消息：在字幕上收藏了这条回复的语音时，收藏的 id（见 stores/favorites.ts）
  favoriteId?: string
}

export interface SendMessageOptions {
  // 附带的划词内容
  quote?: string
  // 附带的图片，需先通过 addImage 保存
  images?: ImageRef[]
  // 附带的音频，需先通过 addAudio 保存
  audios?: AudioRef[]
  // 附带的文档，需先通过 addDocument 保存
  documents?: DocumentRef[]
  // 意图明确时直接调用指定工具，跳过意图识别（如划词工具栏上的按钮）
  directCall?: DirectToolCall
  // 用户在输入框旁指定的技能 id（如网页搜索、深度研究）：意图识别选出的技能中一定包含它们，执行时一定要用
  requestedSkills?: string[]
}

// 主动交互时说话的选项
export interface ProactiveSpeakOptions {
  // 时机的名称，显示在回复下方
  label: string
  // 获取信息可以使用的技能（只保留了读取信息的工具），为空时直接生成
  skills?: Skill[]
}

// 在 Agent 进程中运行的一轮回复属于哪个会话的哪条回复：随运行交给 Agent 进程（见 runAgentTask 的 tag），
// 界面刷新后据此接回运行。directCall：这一轮是划词工具栏上的按钮（一次性的操作，不整理记忆）
interface RunTarget {
  sessionId: string
  assistantIndex: number
  directCall?: boolean
}

// 界面刷新前开始、还在 Agent 进程中继续的运行（见 recoverRuns）
interface ResumeTarget extends RunTarget {
  runId: string
}

function runTag(target: RunTarget): string {
  return JSON.stringify(target)
}

function parseRunTag(tag: string | undefined): RunTarget | null {
  try {
    const value = JSON.parse(tag ?? '') as Partial<RunTarget>
    if (typeof value.sessionId !== 'string' || !Number.isInteger(value.assistantIndex)) return null
    return { sessionId: value.sessionId, assistantIndex: value.assistantIndex!, ...(value.directCall ? { directCall: true } : {}) }
  }
  catch {
    return null
  }
}

// 一轮回复的触发方式：用户发言，或系统事件（如提醒到时、主动交互）。
// resume：接回界面刷新前开始的运行，用户消息与占位回复都已经在会话中
type Turn =
  | { type: 'user', content: string, resume?: ResumeTarget } & SendMessageOptions
  | { type: 'event', content: string, proactive?: ProactiveSpeakOptions }

// 用户对授权请求的回应
export type PermissionDecision = 'deny' | 'once' | 'always'

// 正在等待用户回应的授权请求
export interface PendingPermission {
  id: string
  request: PermissionRequest
}

// 排队等待显示的授权请求：模型可能在同一轮中并行调用几个需要授权的工具（如一次写两个文件）
interface QueuedPermission {
  request: PermissionRequest
  // 发起请求的这一轮回复的 AbortSignal：这一轮被打断后不再显示，直接拒绝
  signal?: AbortSignal
  resolve: (allowed: boolean) => void
}

// 授权请求无人回应多久后视为拒绝
const PERMISSION_TIMEOUT = 2 * 60 * 1000

// 正在等待用户回答的问题（工具执行中 LLM 用 ask_user 提问），界面上显示为提问卡片
export interface PendingQuestion {
  id: string
  question: UserQuestion
}

// 问题无人回答多久后视为没有回答（想一想、查一下资料需要时间，比授权请求等得久一些）
const QUESTION_TIMEOUT = 5 * 60 * 1000

// 较早的划词内容与结果卡片在请求中截断到的长度，节省上下文
const HISTORY_ATTACHMENT_LENGTH = 2000
// 用第一条消息自动生成的会话标题的长度
const SESSION_TITLE_LENGTH = 40
// 更新角色状态时，附带的这一轮之前的对话条数
const CHARACTER_HISTORY_SIZE = 6

// 转换为请求 LLM 的消息：把划词内容、图片标记与已展示的结果卡片拼接到消息正文中。
// 最近一次划词保留全文（追问时工具会从中读取原文），更早的则截断。
// 图片本身不发给对话模型（它不一定支持图片），由图片理解技能根据标记读取。
// withToolLogs：附上每轮的工具调用记录，交给 Agent（意图识别与工具执行）。角色扮演阶段不附上，
// 以免模型模仿这种格式，把记录写进回复里
/**
 * 会话消息 → 发给模型的消息。
 * withEmotionTags：桌宠之前的回复使用带情绪标签、动作标签的原文（角色扮演阶段）；不带时用去掉标签的文字（意图识别、工具执行、检索记忆）
 */
function toModelMessages(messages: ChatMessage[], options: { withToolLogs?: boolean, withEmotionTags?: boolean } = {}): ModelMessage[] {
  let latestQuoteIndex = -1
  messages.forEach((message, index) => {
    if (message.quote) latestQuoteIndex = index
  })

  return messages.flatMap((message, index): ModelMessage[] => {
    if (message.role === 'system') return []

    if (message.role === 'user') {
      const images = message.images ?? []
      const audios = message.audios ?? []
      const documents = message.documents ?? []
      let content = message.content
        || [
          images.length && `（发送了 ${images.length} 张图片）`,
          audios.length && `（发送了 ${audios.length} 个音频）`,
          documents.length && `（发送了 ${documents.length} 个文件）`,
        ].filter(Boolean).join('')
      if (message.quote) {
        content = attachQuote(content, index === latestQuoteIndex ? message.quote : truncate(message.quote, HISTORY_ATTACHMENT_LENGTH))
      }
      if (images.length) {
        content = `${content}\n\n${imageMarkers(images.map((image) => image.id))}`
      }
      if (audios.length) {
        content = `${content}\n\n${audioMarkers(audios)}`
      }
      if (documents.length) {
        content = `${content}\n\n${documentMarkers(documents)}`
      }
      return [{ role: 'user', content }]
    }

    const cards = (message.displays ?? [])
      .map((display) => `【已展示给用户的「${display.title}」】\n${truncate(display.content, HISTORY_ATTACHMENT_LENGTH)}`)
    const text = options.withEmotionTags ? (message.rawContent ?? message.content) : message.content
    // 回复失败或被打断、只保留了执行过程的消息没有内容，部分服务商不接受空的 assistant 消息
    const content = [text, ...cards].filter(Boolean).join('\n\n')
      || (message.interrupted ? '（这次回复被用户打断了）' : '（这次回复失败了，没有内容）')
    return [{ role: 'assistant', content: options.withToolLogs ? appendToolLog(content, message.toolLog) : content }]
  })
}

// 等待 promise；打断时不再等待，立即以打断的原因结束（promise 本身仍会在后台完成）
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

// 一个会话，包含其自身的消息历史
export interface ChatSession {
  id: string
  title: string
  messages: ChatMessage[]
  createdAt: number
  updatedAt: number
}

// 附加的图片、音频中还没有的（按 id）
function newRefs<T extends { id: string }>(existing: T[] | undefined, added: T[]): T[] {
  return added.filter((ref) => !existing?.some((item) => item.id === ref.id))
}

function createSessionId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `session-${Math.random().toString(36).slice(2)}`
}

export const useChatStore = defineStore('chat', () => {
  const providersStore = useProvidersStore()
  const languageStore = useLanguageStore()
  const personaStore = usePersonaStore()
  const agentStore = useAgentStore()
  const remindersStore = useRemindersStore()
  const memoryStore = useMemoryStore()
  const characterStore = useCharacterStore()
  const modelsStore = useModelsStore()

  function createSession(title = '新对话'): ChatSession {
    const now = Date.now()
    return { id: createSessionId(), title, messages: [{ role: 'system', content: personaStore.systemPrompt }], createdAt: now, updatedAt: now }
  }

  // 所有会话：数据较大（消息、结果卡片、执行过程），以 JSON 字符串整体保存在 IndexedDB 中，启动后异步加载。
  // 加载完成前新建的会话（如启动后立刻发了消息）放在保存的会话前面
  const { data: sessions, ready: sessionsReady } = useIndexedDBStorage<ChatSession[]>('chat/sessions', [], {
    merge: (stored, current) => [...current.filter((session) => !stored.some((s) => s.id === session.id)), ...stored],
  })
  // 当前选中的会话 id
  const currentSessionId = useLocalStorage<string>('chat/currentSessionId', '')

  // 是否正在等待/接收流式响应
  const isStreaming = ref(false)
  // Agent 当前进度的描述（如「正在使用技能：天气」），为空表示没有在使用技能
  const agentStatus = ref('')
  // 正在等待用户回应的授权请求（如截取屏幕），界面上显示为授权卡片；同时有几个请求时一次显示一张
  const pendingPermission = ref<PendingPermission | null>(null)
  let settlePermission: ((decision: PermissionDecision) => void) | null = null
  // 排在正在显示的那张卡片之后、还没有显示的授权请求
  const permissionQueue: QueuedPermission[] = []
  const queuedPermissionCount = ref(0)
  // 正在等待用户回答的问题，界面上显示为提问卡片
  const pendingQuestion = ref<PendingQuestion | null>(null)
  let settleQuestion: ((answer: string | null) => void) | null = null

  // 发送消息时的钩子函数，用于在流式响应的不同阶段进行处理
  const onStartHooks = ref<(() => Promise<void>)[]>([])
  const onFirstChunkArrivedHooks = ref<(() => Promise<void>)[]>([])
  const onChunkHooks = ref<((delta: string) => Promise<void>)[]>([])
  const onFinishHooks = ref<((text: string) => Promise<void>)[]>([])
  const onErrorHooks = ref<((error: unknown) => Promise<void>)[]>([])
  // 用户打断时的钩子函数（无论是否正在生成回复），用于停止语音合成与播放
  const onInterruptHooks = ref<(() => Promise<void>)[]>([])

  // 正在进行的这一轮回复的 AbortController，打断时用它取消这一轮的所有请求
  let replyController: AbortController | null = null

  // 当前选中的会话（会话加载完成后才能找到）
  const currentSession = ref<ChatSession | null>(null)
  sessionsReady.then(() => {
    sessions.value.sort((a, b) => b.updatedAt - a.updatedAt)
    currentSession.value = sessions.value.find((s) => s.id === currentSessionId.value) ?? null
  })
  // 当前选中会话的消息列表
  const messages = computed(() => currentSession.value?.messages ?? [])
  // 用于界面展示的消息列表，过滤掉隐藏的系统提示词
  const visibleMessages = computed(() => messages.value.filter((message) => message.role !== 'system' && !message.hidden))

  // 将指定会话移动到最前面
  function moveSessionToFront(id: string) {
    const index = sessions.value.findIndex((s) => s.id === id)
    if (index <= 0) return // 已在首位或未找到
    const session = sessions.value.splice(index, 1)[0]
    if (!session) return
    sessions.value.unshift(session)
  }

  // 获取当前会话，若不存在则新建一个并选中
  function ensureCurrentSession(): ChatSession {
    const existing = currentSession.value
    if (existing) return existing

    const session = createSession()
    sessions.value.unshift(session)
    currentSessionId.value = session.id
    currentSession.value = sessions.value[0]!
    return currentSession.value
  }

  // 新建一个会话并选中，返回其 id
  function createNewSession(title?: string): string { 
    const session = createSession(title)
    sessions.value.unshift(session)
    currentSessionId.value = session.id
    currentSession.value = sessions.value[0]!
    return session.id
  }

  // 切换当前选中的会话
  function switchSession(id: string) {
    if (!sessions.value.some((s) => s.id === id)) return
    currentSessionId.value = id
  }

  // 删除会话，若删除的是当前会话则自动切换到其他会话
  function removeSession(id: string) {
    const index = sessions.value.findIndex((s) => s.id === id)
    if (index === -1) return

    const [session] = sessions.value.splice(index, 1)
    removeImagesOf(session?.messages ?? [])

    if (currentSessionId.value === id) {
      currentSessionId.value = sessions.value[0]?.id ?? ''
    }
  }

  // 删除消息中引用的图片、音频与文档数据
  function removeImagesOf(messages: ChatMessage[]) {
    const ids = messages.flatMap((message) => message.images?.map((image) => image.id) ?? [])
    deleteImages(ids).catch((error) => console.warn('[chat] 删除图片失败：', error))
    const audioIds = messages.flatMap((message) => message.audios?.map((audio) => audio.id) ?? [])
    deleteAudios(audioIds).catch((error) => console.warn('[chat] 删除音频失败：', error))
    const documentIds = messages.flatMap((message) => message.documents?.map((document) => document.id) ?? [])
    deleteDocuments(documentIds).catch((error) => console.warn('[chat] 删除文档失败：', error))
  }

  // 重命名会话
  function renameSession(id: string, title: string) {
    const session = sessions.value.find((s) => s.id === id)
    if (!session) return
    session.title = title
  }

  // 同一时间只生成一条回复：用户消息与系统事件（如提醒到时）按顺序排队执行
  let pendingReply: Promise<unknown> = Promise.resolve()
  function enqueueReply(turn: Turn): Promise<string> {
    const task = pendingReply.then(() => reply(turn))
    pendingReply = task.catch(() => {})
    return task
  }

  // 用户最近一次发消息的时间（主动交互据此判断是否刚聊过天、用户有没有回应）
  const lastUserMessageAt = ref(0)

  // 发送一条用户消息，并以流式方式接收模型回复，期间通过 hooks 回调通知调用方
  function sendMessage(content: string, options: SendMessageOptions = {}) {
    lastUserMessageAt.value = Date.now()
    return enqueueReply({ type: 'user', content, ...options })
  }

  // 让桌宠针对一个系统事件主动开口说话，event 为对事件的描述；返回说了什么（失败时为空字符串）。
  // 主动交互时可以带上只读的技能，先获取需要的信息（如天气）再说
  function speakProactively(event: string, proactive?: ProactiveSpeakOptions) {
    return enqueueReply({ type: 'event', content: event, ...(proactive ? { proactive } : {}) })
  }

  // 将 Agent 事件转换为界面上展示的进度描述
  function describeAgentEvent(event: AgentEvent): string {
    switch (event.type) {
      case 'routing':
        return ''
      case 'routed':
        return event.decision.task ? '正在分析需要哪些技能' : ''
      case 'skills-loaded':
        return `正在使用技能：${event.skills.map((skill) => skill.name).join('、')}`
      default:
        return agentStatus.value
    }
  }

  // 技能请求授权：已设为「始终允许」的直接通过，否则打开对话面板显示授权卡片，等待用户选择。
  // 模型在同一轮中并行调用了几个需要授权的工具时，请求依次排队、一次显示一张，不会因为来了新的请求就把之前的当成拒绝。
  // signal 为发起请求的这一轮回复的 AbortSignal：这一轮被打断后，还在等待的与之后才到的请求都视为拒绝
  function requestPermission(request: PermissionRequest, signal?: AbortSignal): Promise<boolean> {
    if (agentStore.isAlwaysAllowed(request.kind)) return Promise.resolve(true)
    if (signal?.aborted) return Promise.resolve(false)
    return new Promise((resolve) => {
      permissionQueue.push({ request, signal, resolve })
      showNextPermission()
    })
  }

  // 没有正在显示的授权卡片时，显示排在最前面的请求；同时更新排在后面的请求数量
  function showNextPermission() {
    while (!pendingPermission.value && permissionQueue.length) {
      const { request, signal, resolve } = permissionQueue.shift()!
      // 排队期间用户对同类的请求选了「始终允许」，或者这一轮已经被打断
      if (agentStore.isAlwaysAllowed(request.kind)) {
        resolve(true)
        continue
      }
      if (signal?.aborted) {
        resolve(false)
        continue
      }

      useSceneStore().interactiveAreaState.visible = true
      // 显示出来才开始计时，排在后面的请求不会还没轮到就超时
      const timer = setTimeout(() => settlePermission?.('deny'), PERMISSION_TIMEOUT)
      const onAbort = () => settlePermission?.('deny')
      signal?.addEventListener('abort', onAbort, { once: true })
      pendingPermission.value = { id: createSessionId(), request }
      settlePermission = (decision) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        pendingPermission.value = null
        settlePermission = null
        if (decision === 'always') agentStore.setAlwaysAllowed(request.kind, true)
        resolve(decision !== 'deny')
        showNextPermission()
      }
    }
    queuedPermissionCount.value = permissionQueue.length
  }

  // 拒绝所有还在等待的授权请求（正在显示的与排队的）：这一轮回复结束或被打断时
  function denyPendingPermissions() {
    const queued = permissionQueue.splice(0)
    queuedPermissionCount.value = 0
    for (const item of queued) item.resolve(false)
    settlePermission?.('deny')
  }

  // 用户回应正在显示的授权请求
  function respondPermission(decision: PermissionDecision) {
    settlePermission?.(decision)
  }

  // 工具执行中向用户提问：打开对话面板显示提问卡片，等待用户回答。
  // 同一时间只问一个问题；用户跳过、超时没有回答，或者这一轮回复结束时得到 null
  function askUser(question: UserQuestion): Promise<string | null> {
    if (pendingQuestion.value) return Promise.reject(new Error('上一个问题还没有回答，一次只问一个问题'))
    useSceneStore().interactiveAreaState.visible = true

    return new Promise((resolve) => {
      const timer = setTimeout(() => settleQuestion?.(null), QUESTION_TIMEOUT)
      pendingQuestion.value = { id: createSessionId(), question }
      settleQuestion = (answer) => {
        clearTimeout(timer)
        pendingQuestion.value = null
        settleQuestion = null
        resolve(answer)
      }
    })
  }

  // 用户回答问题；answer 为 null 表示跳过
  function answerQuestion(answer: string | null) {
    const text = answer?.trim()
    settleQuestion?.(text ? text : null)
  }

  // 生成一轮回复，返回回复的文字（失败时为空字符串）：
  // 1. 意图识别 + 工具执行（用户发言时由 Agent 完成；主动交互时只用指定的只读技能获取信息）；
  // 2. 将工具执行结果附加到人设提示词之后，由 LLM 以角色口吻流式生成最终回复
  async function reply(turn: Turn): Promise<string> {
    // 等会话加载完成，否则找不到当前的会话，会另外新建一个
    await sessionsReady
    const provider = providersStore.getCurrentLLMProvider()
    if (!provider) {
      onErrorHooks.value.forEach(hook => hook(new Error('未配置可用的 LLM Provider')))
      return ''
    }
    const proactive = turn.type === 'event' ? turn.proactive : undefined
    const resume = turn.type === 'user' ? turn.resume : undefined
    // 接回的运行：那条回复要还在（排队期间会话可能被删掉了），否则不再需要这次运行
    const resumedSession = resume ? resumableSession(resume) : null
    if (resume && !resumedSession) {
      cancelAgentRun(resume.runId)
      return ''
    }
    onStartHooks.value.forEach(hook => hook())

    const session = resumedSession ?? ensureCurrentSession()

    if (turn.type === 'user' && !resume) {
      const quote = turn.quote?.trim()
      const images = turn.images?.slice(0, MAX_IMAGES)
      const audios = turn.audios?.slice(0, MAX_AUDIOS)
      const documents = turn.documents?.slice(0, MAX_DOCUMENTS)
      const requestedSkills = turn.requestedSkills?.filter((id) => agentStore.activeSkills.some((skill) => skill.id === id))
      session.messages.push({
        role: 'user',
        content: turn.content,
        ...(quote ? { quote: quote.slice(0, MAX_TEXT_LENGTH) } : {}),
        ...(images?.length ? { images } : {}),
        ...(audios?.length ? { audios } : {}),
        ...(documents?.length ? { documents } : {}),
        ...(requestedSkills?.length ? { requestedSkills } : {}),
      })
      if (session.title === '新对话' && !session.messages.some((m) => m.role === 'assistant')) {
        const attachmentTitle = images?.length ? '图片' : audios?.length ? audios[0]!.name : documents?.length ? documents[0]!.name : '新对话'
        session.title = (turn.content || attachmentTitle).slice(0, SESSION_TITLE_LENGTH)
      }
    }
    else if (turn.type === 'event') {
      // 系统事件以隐藏的用户消息告知 LLM，同时保持 user / assistant 交替，兼容各服务商
      session.messages.push({ role: 'user', content: buildEventMessage(turn.content), hidden: true })
    }
    session.updatedAt = Date.now()
    moveSessionToFront(session.id)
    isStreaming.value = true
    // 打断时取消这一轮回复中的所有请求：意图识别、工具执行、生成回复
    const controller = new AbortController()
    replyController = controller
    const { signal } = controller

    // 请求消息不包含下面新增的占位回复（接回的运行：占位回复已经在会话中，对话到这一轮的用户消息为止）；
    // 系统提示词单独传入，以便附加技能执行结果
    const history = resume ? session.messages.slice(0, resume.assistantIndex) : session.messages
    const systemPrompt = history.find((m) => m.role === 'system')?.content ?? personaStore.systemPrompt
    // 角色扮演阶段的对话：桌宠之前的回复带着情绪标签与动作标签，模型才会照着继续使用标签（否则对话一长，标签越用越少）。
    // 会话很长时只带最近的部分（见 trimDialog），更早的事情由长期记忆负责
    const dialog = trimDialog(toModelMessages(history, { withEmotionTags: true }))
    // 检索记忆用的对话不带标签（标签对语义检索只是干扰）
    const plainDialog = toModelMessages(history)
    // 交给 Agent 的对话不带标签，附上之前每轮的工具调用记录，追问时可以直接使用其中的路径等信息
    const agentDialog = toModelMessages(history, { withToolLogs: true })

    // 占位的 assistant 消息，随流式响应实时更新其内容；使用 Agent 时同时记录执行过程
    const usesAgent = turn.type === 'user' || !!proactive?.skills?.length
    if (resume) {
      // 执行过程从头再收一遍（Agent 进程补发这次运行的所有事件）
      session.messages[resume.assistantIndex]!.trace = createTrace()
    }
    else {
      session.messages.push({
        role: 'assistant',
        content: '',
        ...(usesAgent ? { trace: createTrace() } : {}),
        ...(proactive ? { proactive: { trigger: proactive.label } } : {}),
      })
    }
    const assistantIndex = resume?.assistantIndex ?? session.messages.length - 1
    // 通过会话取出（响应式的）执行过程再修改，界面才会随之更新
    const trace = () => session.messages[assistantIndex]?.trace

    let fullText = ''
    let isFirstChunk = true
    // 回复前读到的角色状态与这一轮的场景，回复结束（或被打断）后用来更新角色状态
    let character: CharacterReading | null = null
    let scene: CharacterScene = turn.type === 'user' ? 'chat' : proactive ? 'proactive' : 'event'
    let agentResult: AgentResult | null = null
    try {
      // 角色回复用对话模型；意图识别、工具执行、识图可以各自单独指定模型（见 stores/models.ts），没有指定时也用对话模型
      const model = resolveLanguageModel(provider)
      // Agent 可能在 Agent 进程中运行：传过去的是模型的连接信息
      const executorModel = modelsStore.resolveSpec('executor') ?? toModelSpec(provider)

      // 角色状态读取：与记忆检索、意图识别并行进行（上一轮的更新还没完成时会稍等一下）；读取失败不影响对话
      const characterPromise = characterStore.read().catch((error) => {
        console.warn('[chat] 读取角色状态失败：', error)
        return null
      })

      // 记忆读取：根据最新的用户消息检索相关的长期记忆，与意图识别并行进行；检索失败不影响对话。
      // 主动交互时根据事件说明检索，以便说起用户的近况、计划
      const recallPromise = turn.type === 'user' || proactive
        ? memoryStore.recall(plainDialog).catch((error) => {
            console.warn('[chat] 检索记忆失败：', error)
            return null
          })
        : Promise.resolve(null)

      // 阶段一、二：意图识别与工具执行，不需要技能时返回 null
      if (turn.type === 'user') {
        const task: AgentTask = {
          models: {
            executor: executorModel,
            // 意图识别只区分闲聊与任务，可以用便宜快速的小模型
            router: modelsStore.resolveSpec('router') ?? undefined,
            vision: modelsStore.resolveSpec('vision') ?? undefined,
            // 听音频的模型只有音频理解技能用到：配置有误时退回执行模型（由技能提示换一个模型），不影响其他请求
            audio: modelsStore.tryResolveSpec('audio') ?? undefined,
          },
          // 编程技能交给编程工具（OpenCode）时用的模型与路径
          coding: useCodingStore().runSettings(),
          messages: agentDialog,
          // 相关记忆也提供给工具执行阶段，便于推断用户没有明说的参数（如所在城市）
          background: recallPromise.then((recalled) => recalled?.facts ?? ''),
          skills: agentStore.activeSkills,
          directCall: turn.directCall,
          // 用户在输入框旁指定的技能：照常意图识别，但一定会用它们（也可以再用其他技能）
          requestedSkills: turn.requestedSkills,
          abortSignal: signal,
          onEvent: (event) => {
            agentStatus.value = describeAgentEvent(event)
            const current = trace()
            if (current) applyAgentEvent(current, event)
          },
          // 授权请求带上这一轮的 AbortSignal：被打断后还在等待的请求一律拒绝
          requestPermission: (request) => requestPermission(request, signal),
          // 参数不明确时，在执行中途向用户提问，回答后继续
          askUser,
          setStatus: (status) => { agentStatus.value = status },
          // 工具产生的图片（如截图）附加到这轮的用户消息上，后续追问时图片理解技能可以继续使用。
          // 接回的运行会补发刷新前已经附加过的，按 id 去重
          attachImages: (images) => {
            const userMessage = session.messages[assistantIndex - 1]
            if (userMessage?.role === 'user') userMessage.images = [...(userMessage.images ?? []), ...newRefs(userMessage.images, images)]
          },
          // 技能读取的音频（如授权文件夹中的音频文件）同样附加到这轮的用户消息上
          attachAudios: (audios) => {
            const userMessage = session.messages[assistantIndex - 1]
            if (userMessage?.role === 'user') userMessage.audios = [...(userMessage.audios ?? []), ...newRefs(userMessage.audios, audios)]
          },
        }
        // 在 Agent 进程中运行时，界面刷新后可以接回（见 recoverRuns）
        agentResult = resume
          ? await resumeAgentTask(resume.runId, task)
          : await runAgentTask(task, { tag: runTag({ sessionId: session.id, assistantIndex, ...(turn.directCall ? { directCall: true } : {}) }) })
      }
      else if (proactive?.skills?.length) {
        agentResult = await runAgentTask({
          mode: 'proactive',
          models: { executor: executorModel, audio: modelsStore.tryResolveSpec('audio') ?? undefined },
          messages: agentDialog,
          background: recallPromise.then((recalled) => recalled?.facts ?? ''),
          skills: proactive.skills,
          abortSignal: signal,
          onEvent: (event) => {
            agentStatus.value = describeAgentEvent(event)
            const current = trace()
            if (current) applyAgentEvent(current, event)
          },
          setStatus: (status) => { agentStatus.value = status },
        })
      }
      // 不是所有工具都能中途取消：被打断时丢掉执行结果
      signal.throwIfAborted()
      if (agentResult) {
        const message = session.messages[assistantIndex]!
        message.skills = agentResult.skills.map((skill) => skill.id)
        if (agentResult.displays.length) message.displays = agentResult.displays
        const toolLog = buildToolLog(agentResult)
        if (toolLog) message.toolLog = toolLog
      }

      const recalled = await untilAborted(recallPromise, signal)
      if (recalled) {
        session.messages[assistantIndex]!.memories = recalled.memories.map(({ id, category, content, core }) => ({ id, category, content, core }))
      }

      // 用户的请求用到了技能时，这一轮是在总结执行结果
      if (turn.type === 'user' && agentResult) scene = 'task'
      character = await untilAborted(characterPromise, signal)

      // 阶段三：以角色口吻润色执行结果（或直接闲聊）。系统提示词只有人设（加一段固定的说明），每轮都相同；
      // 这一轮的参考信息——角色此刻的状态、相关记忆、技能执行结果、回复语言——附在最新一条用户消息后面（不写进会话）。
      // 这样人设与之前的对话每轮都和上次的请求相同，服务商的提示词缓存才能命中（见 withTurnContext）。
      // 回复语言放在最后，改了设置马上生效，也不会被之前的对话用的语言带偏
      const system = [systemPrompt, TURN_CONTEXT_NOTE].join('\n\n')
      const turnContext = [
        character?.describe(scene),
        recalled?.prompt,
        agentResult && buildAgentContextPrompt(agentResult),
        languageStore.replyLanguagePrompt,
      ]
        .filter(Boolean)
        .join('\n\n')
      const currentTrace = trace()
      if (currentTrace) startReply(currentTrace, Date.now(), agentResult?.error)
      const result = streamText({
        model,
        system,
        messages: withTurnContext(dialog, turnContext),
        abortSignal: signal,
      })

      // 用 fullStream 而不是 textStream：textStream 会丢弃流中的错误（如超出上下文长度、限流），
      // 导致请求失败时只得到一条空回复，界面上也没有任何提示
      for await (const part of result.fullStream) {
        // 被打断：剩下的内容不再处理，免得已经停下的语音又接着说（流被取消时会收到 abort 而不是报错）
        if (signal.aborted || part.type === 'abort') break
        if (part.type === 'error') throw part.error
        if (part.type !== 'text-delta') continue
        const delta = part.text
        if (isFirstChunk) {
          isFirstChunk = false
          agentStatus.value = ''
          onFirstChunkArrivedHooks.value.forEach(hook => hook())
        }

        fullText += delta
        const message = session.messages[assistantIndex]!
        // 显示用的文字过滤掉情绪标签与动作标签（以及末尾还没接收完整的半截标签）；带标签的原文另存一份，之后作为历史发给模型
        message.content = stripReplyTags(fullText, true)
        message.rawContent = fullText
        session.updatedAt = Date.now()
        onChunkHooks.value.forEach(hook => hook(delta))
      }
      signal.throwIfAborted()
      // 没有出错也没有任何文字（如推理模型把输出额度都用在了思考上）时同样视为失败
      if (!fullText.trim()) throw new Error('模型没有返回任何内容，可能是输出长度不够或被服务商拦截了，可以重试或换一个模型')
      settleTrace(session.messages[assistantIndex])

      onFinishHooks.value.forEach(hook => hook(fullText))

      console.warn('fullText', fullText)

      // 角色状态更新：在后台用这一轮的结果更新角色状态（普通聊天、总结执行结果、主动交互、提醒都会更新）
      updateCharacter({ session, assistantIndex, turn, scene, character, agentResult, rawReply: fullText, interrupted: false })

      // 记忆写入：在后台从这一轮对话中提取值得记住的信息，不阻塞下一轮对话。
      // 划词、截图工具栏上的按钮是一次性的操作，不需要整理记忆；
      // 用户在查看或要求忘掉记忆时也不整理，避免刚忘掉的事又被记回去
      const usedMemorySkill = agentResult?.skills.some((skill) => skill.id === MEMORY_SKILL_ID) ?? false
      if (turn.type === 'user' && !turn.directCall && !resume?.directCall && !usedMemorySkill) {
        rememberTurn(session, assistantIndex)
      }
      return stripReplyTags(fullText).trim()
    }
    catch (error) {
      const message = session.messages[assistantIndex]
      if (signal.aborted) {
        // 被打断不算出错，不提示：已经生成的文字保留并标记为被打断，什么都还没有时移除占位回复。
        // 这一轮没有说完，不整理记忆；已经说出了一部分时，被打断本身也会影响角色的状态，照常更新
        settleTrace(message, '已被打断')
        if (fullText.trim()) {
          updateCharacter({ session, assistantIndex, turn, scene, character, agentResult, rawReply: fullText, interrupted: true })
        }
        if (!fullText && !message?.displays && !message?.trace) session.messages.splice(assistantIndex, 1)
        else if (message) message.interrupted = true
        return stripReplyTags(fullText).trim()
      }
      settleTrace(message, errorMessage(error))
      // 未产生任何内容（文字、结果卡片与执行过程）时移除空的占位回复；
      // 执行过工具时保留，便于查看是哪一步出了问题
      if (!fullText && !message?.displays && !message?.trace) {
        session.messages.splice(assistantIndex, 1)
      }
      onErrorHooks.value.forEach(hook => hook(error))
      return ''
    }
    finally {
      if (replyController === controller) replyController = null
      denyPendingPermissions()
      settleQuestion?.(null)
      agentStatus.value = ''
      isStreaming.value = false
    }
  }

  // 接回的运行要接着完成的那条回复：会话还在，回复还没有开始生成（刷新时正在执行工具）
  function resumableSession(target: RunTarget): ChatSession | null {
    const session = sessions.value.find((s) => s.id === target.sessionId)
    const message = session?.messages[target.assistantIndex]
    const userMessage = session?.messages[target.assistantIndex - 1]
    return session && message?.role === 'assistant' && !message.content && userMessage?.role === 'user' ? session : null
  }

  // 界面刷新前开始的运行还在 Agent 进程中继续：连上后接回，接着完成那一轮回复（排队，与新消息依次进行）；
  // 接不回来的（如会话已经删掉、主动交互的运行）打断
  async function recoverRuns(agent: RemoteAgent) {
    await sessionsReady
    for (const run of await agent.listRuns()) {
      const target = run.mode === 'chat' ? parseRunTag(run.tag) : null
      const session = target && resumableSession(target)
      if (!target || !session) {
        agent.cancel(run.runId)
        continue
      }
      const userMessage = session.messages[target.assistantIndex - 1]!
      void enqueueReply({ type: 'user', content: userMessage.content, resume: { ...target, runId: run.runId } })
    }
  }

  // 只在这个页面第一次连上 Agent 进程时找：之后断开重连时，进行中的运行由 runAgentTask 自己接回
  let recovered = false
  onSidecarConnect((agent) => {
    if (recovered) return
    recovered = true
    recoverRuns(agent).catch((error) => console.warn('[chat] 接回界面刷新前的运行失败：', error))
  })

  /**
   * 打断：强制结束正在进行的这一轮回复（取消意图识别、工具执行与生成回复的请求，已经生成的文字保留），
   * 并通过 onInterrupt 钩子通知语音管线停止说话（回复已经生成完、只是语音还没播完时也一样）。
   * 排在后面、还没开始的回复（如刚好到时间的提醒）照常进行
   */
  function interrupt() {
    if (replyController && !replyController.signal.aborted) {
      replyController.abort()
      // 界面立即恢复，不必等请求真正结束
      isStreaming.value = false
      agentStatus.value = ''
    }
    // 正在等待授权（包括排队的）或回答时，视为拒绝、跳过
    denyPendingPermissions()
    settleQuestion?.(null)
    onInterruptHooks.value.forEach(hook => hook())
  }

  // 一轮回复结束时结束执行过程；普通闲聊只有意图识别与生成回复，不保留
  function settleTrace(message: ChatMessage | undefined, error?: string) {
    if (!message?.trace) return
    finishTrace(message.trace, Date.now(), error)
    if (!hasExecution(message.trace)) delete message.trace
  }

  // 整理这一轮对话的记忆，完成后在回复下方显示记住了哪些事
  function rememberTurn(session: ChatSession, assistantIndex: number) {
    const model = modelsStore.tryResolveModel('memoryExtract')
    if (!model) return
    const assistantMessage = session.messages[assistantIndex]
    const dialog = toMemoryDialog(session.messages.slice(0, assistantIndex + 1))
    const batch = createBatchId('turn')
    memoryStore.memorize(dialog, { model, source: `chat:${session.id}`, batch }).then((updates) => {
      const remembered = updates.flatMap((update): RememberedMemory[] =>
        update.action === 'reinforce'
          ? []
          : [{ action: update.action, category: update.category, content: update.content, ...(update.previous ? { previous: update.previous } : {}) }],
      )
      if (assistantMessage && remembered.length > 0) {
        assistantMessage.remembered = remembered
        assistantMessage.rememberedBatch = batch
      }
    })
  }

  // 用这一轮的结果更新角色状态（在后台进行，见 stores/character.ts）；回复前没有读到角色状态时不更新
  function updateCharacter(options: {
    session: ChatSession
    assistantIndex: number
    turn: Turn
    scene: CharacterScene
    character: CharacterReading | null
    agentResult: AgentResult | null
    rawReply: string
    interrupted: boolean
  }) {
    const { session, assistantIndex, turn, scene, character, agentResult, rawReply, interrupted } = options
    if (!character) return
    // 用户说的话：附件只保留简短的说明（与整理记忆相同）；系统事件用事件的说明
    const userMessage = session.messages[assistantIndex - 1]
    const request = turn.type === 'user'
      ? (userMessage && toMemoryDialog([userMessage])[0]?.content) || turn.content || '（发送了附件）'
      : turn.content
    const characterTurn: CharacterTurn = {
      scene,
      at: Date.now(),
      request,
      reply: stripReplyTags(rawReply).trim(),
      rawReply,
      emotionTags: extractEmotionTags(rawReply),
      history: toMemoryDialog(session.messages.slice(0, assistantIndex - 1)).slice(-CHARACTER_HISTORY_SIZE),
      skills: agentResult?.skills.map((skill) => skill.name) ?? [],
      ...(turn.type === 'event' && turn.proactive ? { trigger: turn.proactive.label } : {}),
      interrupted,
    }
    void characterStore.afterTurn(character, characterTurn, { model: modelsStore.tryResolveModel('characterAppraisal') })
  }

  // 撤销某条回复后记住的事情
  async function undoRemembered(message: ChatMessage) {
    if (!message.rememberedBatch) return
    await memoryStore.undo({ batchId: message.rememberedBatch })
    message.remembered = undefined
    message.rememberedBatch = undefined
  }

  // 提醒到时，让桌宠主动提醒用户
  remindersStore.onDue(async (reminder: DueReminder) => {
    const due = formatDateTime(new Date(reminder.dueAt))
    const event = reminder.late
      ? `用户设定在 ${due} 的提醒「${reminder.message}」因为应用当时没有运行而错过了，现在才补上。请提醒用户，并说明晚了。`
      : `用户之前让你设定的提醒时间到了，提醒内容是「${reminder.message}」。请提醒用户。`
    speakProactively(event)
  })

  // 清空当前会话的对话历史，保留隐藏的系统提示词
  function clearMessages() {
    const session = currentSession.value
    if (!session) return
    removeImagesOf(session.messages)
    session.messages = [{ role: 'system', content: personaStore.systemPrompt }]
    session.updatedAt = Date.now()
    moveSessionToFront(session.id)
  }

  // 添加发送消息时的钩子函数，返回取消注册的函数（组件卸载时应调用）
  function onStart(hook: () => Promise<void>) {
    return addHook(onStartHooks, hook)
  }

  function onFirstChunkArrived(hook: () => Promise<void>) {
    return addHook(onFirstChunkArrivedHooks, hook)
  }

  function onChunk(hook: (delta: string) => Promise<void>) {
    return addHook(onChunkHooks, hook)
  }

  function onFinish(hook: (text: string) => Promise<void>) {
    return addHook(onFinishHooks, hook)
  }

  function onError(hook: (error: unknown) => Promise<void>) {
    return addHook(onErrorHooks, hook)
  }

  function onInterrupt(hook: () => Promise<void>) {
    return addHook(onInterruptHooks, hook)
  }


  watch(currentSessionId, (newId) => {
    currentSession.value = sessions.value.find((s) => s.id === newId) ?? null
  })

  return {
    sessions,
    currentSessionId,
    currentSession,
    messages,
    visibleMessages,
    isStreaming,
    agentStatus,
    pendingPermission,
    queuedPermissionCount,
    pendingQuestion,
    lastUserMessageAt,

    createNewSession,
    switchSession,
    removeSession,
    renameSession,

    sendMessage,
    interrupt,
    respondPermission,
    answerQuestion,
    undoRemembered,
    speakProactively,
    onStart,
    onFirstChunkArrived,
    onChunk,
    onFinish,
    onError,
    onInterrupt,
    clearMessages,
  }
})
