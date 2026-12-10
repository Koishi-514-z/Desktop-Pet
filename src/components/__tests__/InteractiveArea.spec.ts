import type { VueWrapper } from '@vue/test-utils'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

interface FakeMessage {
  role: 'user' | 'assistant'
  content: string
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
  agentStatus: string
  pendingPermission: null
  pendingQuestion: null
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
