import type { VueWrapper } from '@vue/test-utils'
import type { BackgroundRecord } from '@/agent/background'
import type { AgentTrace } from '@/agent/trace'
import type { PendingPermission, PendingQuestion } from '@/stores/chat'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

interface FakeMessage {
  role: 'user' | 'assistant'
  content: string
  background?: BackgroundRecord
  trace?: AgentTrace
}

interface FakeSession {
  id: string
  title: string
  messages: FakeMessage[]
  createdAt: number
  updatedAt: number
}

interface FakeChat {
  sessions: FakeSession[]
  currentSessionId: string
  visibleMessages: FakeMessage[]
  isStreaming: boolean
  replyingSessionId: string
  canMoveToBackground: boolean
  canSteer: boolean
  agentStatus: string
  pendingPermission: PendingPermission | null
  pendingQuestion: PendingQuestion | null
  queuedPermissionCount: number
  [key: string]: unknown
}

// 用简单的响应式对象代替对话等 store，直接控制消息列表与「正在回复」等状态
const fake = vi.hoisted(() => ({ chat: undefined as unknown as FakeChat }))

vi.mock('@/stores/chat', async () => {
  const { reactive } = await import('vue')
  fake.chat = reactive({
    sessions: [],
    currentSessionId: 'session-1',
    visibleMessages: [],
    isStreaming: false,
    replyingSessionId: 'session-1',
    canMoveToBackground: false,
    canSteer: false,
    agentStatus: '',
    pendingPermission: null,
    pendingQuestion: null,
    queuedPermissionCount: 0,
    onError: () => () => {},
    createNewSession: () => '',
    switchSession: () => {},
    removeSession: () => {},
    clearMessages: () => {},
    interrupt: () => {},
    moveToBackground: () => true,
    sendMessage: async () => '',
    answerQuestion: () => {},
    respondPermission: () => {},
    undoRemembered: async () => {},
  }) as FakeChat
  return { useChatStore: () => fake.chat }
})

vi.mock('@/stores/audio', async () => {
  const { reactive } = await import('vue')
  const audio = reactive({ isPlaying: false, speechPending: false })
  return { useAudioStore: () => audio }
})

vi.mock('@/stores/capture', async () => {
  const { reactive } = await import('vue')
  const capture = reactive({
    pendingQuote: '',
    pendingImages: [],
    pendingAudios: [],
    pendingDocuments: [],
    takePending: () => ({ quote: '', images: [], audios: [], documents: [] }),
  })
  return { useCaptureStore: () => capture }
})

vi.mock('@/stores/microphone', async () => {
  const { reactive } = await import('vue')
  const microphone = reactive({ isListening: false, isStarting: false, userSpeaking: false, level: 0, error: '', toggle: () => {} })
  return { useMicrophoneStore: () => microphone }
})

vi.mock('@/stores/transcription', async () => {
  const { reactive } = await import('vue')
  const transcription = reactive({ isTranscribing: false, error: '' })
  return { useTranscriptionStore: () => transcription }
})

vi.mock('@/stores/providers', () => ({ useProvidersStore: () => ({ getCurrentASRProvider: () => null }) }))
vi.mock('@/stores/agent', () => ({ useAgentStore: () => ({ activeSkills: [], getSkillById: () => undefined }) }))
vi.mock('@/stores/persona', () => ({ usePersonaStore: () => ({ currentPersona: { name: 'ATRI' } }) }))

import InteractiveArea from '@/components/InteractiveArea.vue'
import { useBackgroundTasksStore } from '@/stores/background-tasks'
import { useSceneStore } from '@/stores/scene'

// jsdom 不做布局：给消息列表装上滚动尺寸。内容高度按已经渲染出来的文字算，
// 和真实情况一样，新内容要等界面更新后才让列表变高
const VIEW_HEIGHT = 300

function fakeScroll(el: HTMLElement) {
  let top = 0
  const height = () => 600 + el.textContent!.length * 10
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => VIEW_HEIGHT })
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: height })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => (top = Math.max(0, Math.min(value, height() - VIEW_HEIGHT))),
  })
  el.scrollTo = vi.fn<(options: ScrollToOptions) => void>(({ top }) => {
    el.scrollTop = top!
  }) as unknown as typeof el.scrollTo
  el.scrollTop = Infinity
  return {
    /** 离底部的距离 */
    gap: () => height() - top - VIEW_HEIGHT,
    get top() { return top },
    set top(value: number) { el.scrollTop = value },
  }
}

let wrapper: VueWrapper | undefined

async function mountChat() {
  useSceneStore().interactiveAreaState.visible = true
  wrapper = mount(InteractiveArea, {
    attachTo: document.body,
    global: { stubs: { AgentTrace: true, ComposerMenu: true, ResizeHandles: true } },
  })
  await nextTick()
  return wrapper
}

async function flush() {
  await nextTick()
  await nextTick()
}

describe('对话面板', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    fake.chat.sessions = []
    fake.chat.visibleMessages = []
    fake.chat.isStreaming = false
    fake.chat.replyingSessionId = 'session-1'
    fake.chat.canMoveToBackground = false
    fake.chat.canSteer = false
    fake.chat.pendingPermission = null
    fake.chat.pendingQuestion = null
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('空会话显示角色的招呼，有消息后消失', async () => {
    const chat = await mountChat()
    expect(chat.get('.empty-state').text()).toContain('嗨，我是 ATRI')

    fake.chat.visibleMessages.push({ role: 'user', content: '你好' })
    await flush()
    expect(chat.find('.empty-state').exists()).toBe(false)
  })

  it('会话列表按日期分组', async () => {
    const now = Date.now()
    const session = (id: string, updatedAt: number) => ({ id, title: id, messages: [], createdAt: updatedAt, updatedAt })
    fake.chat.sessions = [session('今天的', now), session('很久以前的', now - 400 * 24 * 3600_000)]
    const chat = await mountChat()
    const groups = chat.findAll('.session-group')
    expect(groups.map((group) => group.get('.session-group-title').text())).toEqual(['今天', '更早'])
    expect(groups[1]!.get('.title').text()).toBe('很久以前的')
  })

  it('点气泡旁的复制按钮复制这条消息', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    fake.chat.visibleMessages = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好呀，今天过得怎么样？' }]
    const chat = await mountChat()

    const copy = chat.findAll('.bubble-copy')
    expect(copy).toHaveLength(2)
    await copy[1]!.trigger('click')
    await flush()
    expect(writeText).toHaveBeenCalledWith('你好呀，今天过得怎么样？')
    expect(chat.findAll('.bubble-copy')[1]!.classes()).toContain('copied')
  })

  it('正在生成的回复不显示复制按钮', async () => {
    fake.chat.visibleMessages = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好' }]
    fake.chat.isStreaming = true
    const chat = await mountChat()
    expect(chat.findAll('.bubble-copy')).toHaveLength(1)
  })

  it('正在另一个会话中汇报后台任务时，当前会话的最后一条回复不算正在生成', async () => {
    fake.chat.visibleMessages = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好' }]
    fake.chat.isStreaming = true
    fake.chat.replyingSessionId = 'session-2'
    const chat = await mountChat()
    expect(chat.findAll('.bubble-copy')).toHaveLength(2)
  })

  describe('授权与提问', () => {
    const permission = (task: PendingPermission['task']): PendingPermission => ({ id: 'p1', request: { kind: 'files-write', title: '写入文件', reason: '保存报告' }, task })
    const typeAndSend = async (chat: VueWrapper, text: string) => {
      await chat.get('textarea').setValue(text)
      await chat.get('form.input-area').trigger('submit')
    }

    it('正在回复的这一轮在等授权时，输入框中的内容作为拒绝的说明', async () => {
      fake.chat.visibleMessages = [{ role: 'user', content: '写个文件' }, { role: 'assistant', content: '' }]
      fake.chat.isStreaming = true
      fake.chat.pendingPermission = permission(null)
      const respond = vi.spyOn(fake.chat, 'respondPermission' as never)
      const chat = await mountChat()
      expect(chat.get('.permission-title').text()).toBe('ATRI 想写入文件')
      expect(chat.find('.request-task').exists()).toBe(false)

      await typeAndSend(chat, '别覆盖')
      expect(respond).toHaveBeenCalledWith('deny', '别覆盖')
    })

    it('后台任务在等授权或回答时注明是哪个任务，只能在卡片上回应，输入框照常聊天', async () => {
      const task = { id: 't1', title: '调研开源 TTS' }
      fake.chat.visibleMessages = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好' }]
      fake.chat.pendingPermission = permission(task)
      fake.chat.pendingQuestion = { id: 'q1', question: { question: '要看哪方面？' }, task }
      const respond = vi.spyOn(fake.chat, 'respondPermission' as never)
      const answer = vi.spyOn(fake.chat, 'answerQuestion' as never)
      const sendMessage = vi.spyOn(fake.chat, 'sendMessage' as never)
      const chat = await mountChat()
      expect(chat.findAll('.request-task').map((item) => item.text())).toEqual(['后台任务「调研开源 TTS」', '后台任务「调研开源 TTS」'])
      expect(chat.get('textarea').attributes('placeholder')).toBe('说点什么…')

      await typeAndSend(chat, '今天天气不错')
      expect(sendMessage).toHaveBeenCalledWith('今天天气不错', {})
      expect(respond).not.toHaveBeenCalled()
      expect(answer).not.toHaveBeenCalled()

      await chat.get('.permission-button.primary').trigger('click')
      expect(respond).toHaveBeenCalledWith('once')
      await chat.get('.question-card .question-field').setValue('音质')
      await chat.get('.question-card form').trigger('submit')
      expect(answer).toHaveBeenCalledWith('音质')
    })
  })

  describe('后台任务', () => {
    const task = (id: string, sessionId = 'session-1') => ({ id, title: `调研 ${id}`, sessionId, startedAt: Date.now() - 65_000, progress: '深度研究：阅读网页', steerable: true })

    it('执行工具时可以转到后台；转过去的回复注明状态', async () => {
      fake.chat.visibleMessages = [{ role: 'user', content: '调研一下' }, { role: 'assistant', content: '' }]
      fake.chat.isStreaming = true
      const move = vi.spyOn(fake.chat, 'moveToBackground' as never)
      const chat = await mountChat()
      expect(chat.find('.to-background').exists()).toBe(false)
      fake.chat.canMoveToBackground = true
      await flush()
      await chat.get('.to-background').trigger('click')
      expect(move).toHaveBeenCalled()

      const trace: AgentTrace = { startedAt: 1, nodes: [{ kind: 'step', status: 'running', startedAt: 1, tools: [] }] }
      fake.chat.visibleMessages = [{ role: 'user', content: '调研一下' }, { role: 'assistant', content: '我去查', trace, background: { id: 'a', title: '调研', status: 'running', startedAt: 1 } }]
      fake.chat.isStreaming = false
      fake.chat.canMoveToBackground = false
      await flush()
      expect(chat.get('.background-tag').text()).toBe('正在后台进行')
      // 执行过程还在继续
      expect(chat.getComponent({ name: 'AgentTrace' }).props()).toMatchObject({ live: true, background: true })
      fake.chat.visibleMessages[1]!.background!.status = 'done'
      await flush()
      expect(chat.get('.background-tag').text()).toBe('已在后台做完')
      expect(chat.getComponent({ name: 'AgentTrace' }).props('live')).toBe(false)
    })

    it('任务栏显示进度与用时，可以补充要求，停止前要再确认一次', async () => {
      const store = useBackgroundTasksStore()
      const steer = vi.fn<(text: string) => boolean>(() => true)
      const stop = vi.fn<() => void>()
      const chat = await mountChat()
      expect(chat.find('.background-tasks').exists()).toBe(false)
      store.add(task('a'), { steer, stop })
      await flush()
      expect(chat.get('.task-title').text()).toBe('调研 a')
      expect(chat.get('.task-progress').text()).toBe('深度研究：阅读网页 · 1分钟5秒')

      fake.chat.pendingPermission = { id: 'p1', request: { kind: 'x', title: '写入文件', reason: '' }, task: { id: 'a', title: '调研 a' } }
      await flush()
      expect(chat.get('.task-progress').text()).toContain('等你回应')
      fake.chat.pendingPermission = null

      const [adjust, stopButton] = chat.findAll('.task-button')
      await adjust!.trigger('click')
      await chat.get('.task-field').setValue('只看中文的')
      await chat.get('.task-adjust').trigger('submit')
      expect(steer).toHaveBeenCalledWith('只看中文的')
      expect(chat.find('.task-adjust').exists()).toBe(false)
      expect(chat.get('.task-progress').text()).toContain('已经补充')

      await stopButton!.trigger('click')
      expect(stop).not.toHaveBeenCalled()
      expect(stopButton!.text()).toBe('确认停止？')
      await stopButton!.trigger('click')
      expect(stop).toHaveBeenCalledTimes(1)
    })

    it('在其他会话中做完的留着提示，点一下去查看', async () => {
      fake.chat.sessions = [{ id: 'session-2', title: 'TTS 调研', messages: [], createdAt: 1, updatedAt: 1 }]
      const switchSession = vi.spyOn(fake.chat, 'switchSession' as never)
      const store = useBackgroundTasksStore()
      store.add(task('a', 'session-2'), { steer: () => true, stop: () => {} })
      store.finish('a', 'done')
      const chat = await mountChat()
      expect(chat.get('.task-progress').text()).toBe('做完了')
      expect(chat.get('.task-button').text()).toBe('查看')
      await chat.get('.task-button').trigger('click')
      expect(switchSession).toHaveBeenCalledWith('session-2')
    })
  })

  describe('自动滚动', () => {
    async function mountScrolled() {
      fake.chat.visibleMessages = [{ role: 'user', content: '讲个故事' }, { role: 'assistant', content: '从前' }]
      const chat = await mountChat()
      const messages = chat.get('.messages')
      const scroll = fakeScroll(messages.element as HTMLElement)
      // 往上翻看
      const scrollUp = async (top = 0) => {
        scroll.top = top
        await messages.trigger('scroll')
      }
      return { chat, scroll, scrollUp }
    }

    it('停在底部时跟着新内容滚动', async () => {
      const { chat, scroll } = await mountScrolled()
      const before = scroll.top
      fake.chat.visibleMessages[1]!.content += '，有一座山，山里有座庙'
      await flush()
      expect(scroll.top).toBeGreaterThan(before)
      expect(scroll.gap()).toBe(0)
      expect(chat.find('.jump-latest').exists()).toBe(false)
    })

    it('往上翻看时不打扰，显示「回到最新」，点一下回到底部', async () => {
      const { chat, scroll, scrollUp } = await mountScrolled()
      await scrollUp(100)
      expect(chat.get('.jump-latest').text()).toBe('回到最新')

      fake.chat.visibleMessages[1]!.content += '，有一座山，山里有座庙'
      await flush()
      expect(scroll.top).toBe(100)

      // 新增的不是自己发的消息（如主动说话）也不打扰
      fake.chat.visibleMessages.push({ role: 'assistant', content: '对了，该吃午饭啦' })
      await flush()
      expect(scroll.top).toBe(100)

      await chat.get('.jump-latest').trigger('click')
      expect(scroll.gap()).toBe(0)
      expect(chat.find('.jump-latest').exists()).toBe(false)
    })

    it('正在回复时按钮提示「正在回复」', async () => {
      const { chat, scrollUp } = await mountScrolled()
      fake.chat.isStreaming = true
      await scrollUp()
      expect(chat.get('.jump-latest').text()).toBe('正在回复')
      expect(chat.get('.jump-latest').classes()).toContain('live')
    })

    it('自己发了消息总是回到底部', async () => {
      const { chat, scroll, scrollUp } = await mountScrolled()
      await scrollUp()

      fake.chat.visibleMessages.push({ role: 'user', content: '然后呢？' }, { role: 'assistant', content: '' })
      await flush()
      expect(scroll.top).toBeGreaterThan(0)
      expect(scroll.gap()).toBe(0)
      expect(chat.find('.jump-latest').exists()).toBe(false)
    })
  })
})
