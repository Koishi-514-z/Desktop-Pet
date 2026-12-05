import type { Ref } from 'vue'
import type { VueWrapper } from '@vue/test-utils'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import SubtitleBar from '@/components/SubtitleBar.vue'
import { useSceneStore } from '@/stores/scene'

interface FakeMessage {
  role: 'user' | 'assistant'
  content: string
}

type ErrorHook = (error: unknown) => Promise<void>

interface FakeChat {
  visibleMessages: FakeMessage[]
  currentSession: { id: string }
  isStreaming: boolean
  agentStatus: string
  sendMessage: (content: string) => Promise<string>
  interrupt: () => void
  onError: (hook: ErrorHook) => () => void
}

interface FakeAudio {
  isPlaying: boolean
  speechPending: boolean
  replay: { text: string, speaker: string } | null
}

// 用简单的响应式对象代替对话、语音等 store，直接控制「桌宠在说话」「正在生成回复」等状态
const fake = vi.hoisted(() => ({
  chat: undefined as unknown as FakeChat,
  audio: undefined as unknown as FakeAudio,
  hasProvider: true,
  errorHooks: new Set<ErrorHook>(),
  // 全局鼠标坐标（桌面应用中轮询得到），用来判断鼠标是否停在字幕上
  cursor: undefined as unknown as Ref<{ x: number, y: number } | null>,
}))

vi.mock('@/composables/desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/composables/desktop')>()
  const { ref } = await import('vue')
  fake.cursor = ref(null)
  return { ...actual, useDesktopCursor: () => fake.cursor }
})

vi.mock('@/stores/chat', async () => {
  const { reactive } = await import('vue')
  fake.chat = reactive({
    visibleMessages: [],
    currentSession: { id: 'session-1' },
    isStreaming: false,
    agentStatus: '',
    sendMessage: async () => '',
    interrupt: () => {},
    onError: (hook: ErrorHook) => {
      fake.errorHooks.add(hook)
      return () => fake.errorHooks.delete(hook)
    },
  }) as FakeChat
  return { useChatStore: () => fake.chat }
})

vi.mock('@/stores/audio', async () => {
  const { reactive } = await import('vue')
  fake.audio = reactive({ isPlaying: false, speechPending: false, replay: null }) as FakeAudio
  return { useAudioStore: () => fake.audio }
})

vi.mock('@/stores/favorites', () => {
  const store = {
    load: async () => {},
    isFavorited: () => false,
    isSaving: () => false,
    favoriteMessage: async () => {},
    unfavoriteMessage: async () => {},
    stop: () => {},
  }
  return { useFavoritesStore: () => store }
})

vi.mock('@/stores/persona', () => {
  const store = { currentPersona: { name: '小桃' } }
  return { usePersonaStore: () => store }
})

vi.mock('@/stores/providers', () => {
  const store = { getCurrentLLMProvider: () => (fake.hasProvider ? { id: 'llm' } : null) }
  return { useProvidersStore: () => store }
})

// 模拟对话 store 发送消息：先排队（异步）再加入用户消息、开始生成回复，由测试决定何时回复完或者出错
let finishReply: (reply: string) => void = () => {}
let failReply: (error: Error) => void = () => {}

async function simulateSend(content: string): Promise<string> {
  await Promise.resolve()
  fake.chat.visibleMessages.push({ role: 'user', content })
  fake.chat.isStreaming = true
  return new Promise<string>((resolve) => {
    finishReply = (reply) => {
      if (reply) fake.chat.visibleMessages.push({ role: 'assistant', content: reply })
      fake.chat.isStreaming = false
      resolve(reply)
    }
    failReply = (error) => {
      fake.errorHooks.forEach((hook) => hook(error))
      fake.chat.isStreaming = false
      resolve('')
    }
  })
}

// 等待异步的发送流程走完（不用 flushPromises：它依赖被假计时器接管的 setImmediate）
async function settle() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
  await nextTick()
}

async function advance(ms: number) {
  vi.advanceTimersByTime(ms)
  await nextTick()
}

// 桌宠说了一句话（语音从开始到播完）：字幕出现，说完后开始隐藏的倒计时
async function speakOnce() {
  fake.audio.isPlaying = true
  await nextTick()
  fake.audio.isPlaying = false
  await nextTick()
}

const ROUND: FakeMessage[] = [
  { role: 'user', content: '你好' },
  { role: 'assistant', content: '你好呀' },
]

function mountSubtitle() {
  return mount(SubtitleBar, { attachTo: document.body })
}

async function mountAfterRound(messages: FakeMessage[] = ROUND) {
  fake.chat.visibleMessages.push(...messages)
  const wrapper = mountSubtitle()
  await speakOnce()
  return wrapper
}

const isVisible = (wrapper: VueWrapper) => wrapper.find('.subtitle').exists()
const upButton = (wrapper: VueWrapper) => wrapper.findAll('.nav-button')[0]!
const downButton = (wrapper: VueWrapper) => wrapper.findAll('.nav-button')[1]!
const textarea = (wrapper: VueWrapper) => wrapper.get<HTMLTextAreaElement>('textarea')
const speaker = (wrapper: VueWrapper) => wrapper.get('.speaker-name').text()
const subtitleText = (wrapper: VueWrapper) => wrapper.get('.subtitle-text').text()

describe('字幕', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    setActivePinia(createPinia())
    fake.chat.visibleMessages = []
    fake.chat.isStreaming = false
    fake.chat.agentStatus = ''
    fake.chat.sendMessage = vi.fn<FakeChat['sendMessage']>(simulateSend)
    fake.chat.interrupt = vi.fn<FakeChat['interrupt']>()
    fake.audio.isPlaying = false
    fake.audio.speechPending = false
    fake.audio.replay = null
    fake.hasProvider = true
    // 鼠标在别处
    fake.cursor.value = { x: 5000, y: 5000 }
  })

  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  describe('输入模式', () => {
    it('一轮对话结束后，在最后一条消息上再点 ↓ 切换到输入模式（显示为「我」），按 Enter 发送', async () => {
      const wrapper = await mountAfterRound()
      expect(subtitleText(wrapper)).toBe('你好呀')
      expect(wrapper.find('.favorite-button').exists()).toBe(true)
      expect(downButton(wrapper).attributes('disabled')).toBeUndefined()
      expect(downButton(wrapper).attributes('title')).toBe('输入消息')

      await downButton(wrapper).trigger('click')
      expect(speaker(wrapper)).toBe('我')
      expect(wrapper.get('.subtitle-card').classes()).toContain('user')
      expect(wrapper.get('.counter').text()).toBe('输入')
      expect(document.activeElement).toBe(textarea(wrapper).element)
      expect(wrapper.find('.favorite-button').exists()).toBe(false)
      expect(wrapper.get('.subtitle-status').text()).toContain('Enter 发送')
      expect(downButton(wrapper).attributes('disabled')).toBeDefined()
      expect(wrapper.get('.send-button').attributes('disabled')).toBeDefined()

      await textarea(wrapper).setValue('  今天天气怎么样  ')
      expect(wrapper.get('.send-button').attributes('disabled')).toBeUndefined()
      await textarea(wrapper).trigger('keydown', { key: 'Enter' })
      expect(fake.chat.sendMessage).toHaveBeenCalledWith('今天天气怎么样')
      await settle()

      // 刚发的消息显示在字幕上，下方显示桌宠在做什么，可以打断
      expect(wrapper.find('textarea').exists()).toBe(false)
      expect(speaker(wrapper)).toBe('我')
      expect(subtitleText(wrapper)).toBe('今天天气怎么样')
      expect(wrapper.get('.subtitle-status').text()).toBe('小桃正在想…')
      expect(wrapper.find('.interrupt-button').exists()).toBe(true)
      fake.chat.agentStatus = '正在使用技能：天气'
      await nextTick()
      expect(wrapper.get('.subtitle-status').text()).toBe('正在使用技能：天气')

      // 等回复的时候不会隐藏
      await advance(60_000)
      expect(isVisible(wrapper)).toBe(true)

      finishReply('晴天哦')
      await settle()
      expect(speaker(wrapper)).toBe('小桃')
      expect(subtitleText(wrapper)).toBe('晴天哦')
      expect(wrapper.find('.subtitle-status').exists()).toBe(false)

      // 回复完、没有语音：按设定的时间隐藏
      await advance(5000)
      expect(isVisible(wrapper)).toBe(false)
    })

    it('桌宠还在说话或者还在生成回复时，最后一条消息上的 ↓ 不能点；不在最后一条时 ↓ 照常切到下一条', async () => {
      fake.chat.visibleMessages.push({ role: 'user', content: '讲个故事' }, { role: 'assistant', content: '从前有座山' })
      const wrapper = mountSubtitle()
      fake.audio.isPlaying = true
      await nextTick()
      expect(downButton(wrapper).attributes('disabled')).toBeDefined()

      fake.audio.isPlaying = false
      fake.chat.isStreaming = true
      await nextTick()
      expect(downButton(wrapper).attributes('disabled')).toBeDefined()

      fake.chat.isStreaming = false
      await nextTick()
      expect(downButton(wrapper).attributes('disabled')).toBeUndefined()

      await upButton(wrapper).trigger('click')
      expect(subtitleText(wrapper)).toBe('讲个故事')
      expect(downButton(wrapper).attributes('title')).toBe('下一条')
      await downButton(wrapper).trigger('click')
      expect(subtitleText(wrapper)).toBe('从前有座山')
      expect(wrapper.find('textarea').exists()).toBe(false)
    })

    it('按 Esc、点 ↑、或者没有内容时按 ↑ 回到最后一条消息，输入的内容保留', async () => {
      const wrapper = await mountAfterRound()
      await downButton(wrapper).trigger('click')
      await textarea(wrapper).setValue('写了一半')
      await textarea(wrapper).trigger('keydown', { key: 'Escape' })
      expect(wrapper.find('textarea').exists()).toBe(false)
      expect(subtitleText(wrapper)).toBe('你好呀')

      await downButton(wrapper).trigger('click')
      expect(textarea(wrapper).element.value).toBe('写了一半')
      // 有内容时 ↑ 留给输入框移动光标
      await textarea(wrapper).trigger('keydown', { key: 'ArrowUp' })
      expect(wrapper.find('textarea').exists()).toBe(true)

      expect(upButton(wrapper).attributes('title')).toBe('回到消息')
      await upButton(wrapper).trigger('click')
      expect(subtitleText(wrapper)).toBe('你好呀')

      await downButton(wrapper).trigger('click')
      await textarea(wrapper).setValue('')
      await textarea(wrapper).trigger('keydown', { key: 'ArrowUp' })
      expect(wrapper.find('textarea').exists()).toBe(false)
      expect(fake.chat.sendMessage).not.toHaveBeenCalled()
    })

    it('Shift + Enter 换行、输入法组字时的 Enter 和没有内容时都不发送；也可以点发送按钮', async () => {
      const wrapper = await mountAfterRound()
      await downButton(wrapper).trigger('click')
      await textarea(wrapper).trigger('keydown', { key: 'Enter' })
      await textarea(wrapper).setValue('   ')
      await textarea(wrapper).trigger('keydown', { key: 'Enter' })
      await textarea(wrapper).setValue('第一行')
      await textarea(wrapper).trigger('keydown', { key: 'Enter', shiftKey: true })
      await textarea(wrapper).trigger('keydown', { key: 'Enter', isComposing: true })
      expect(fake.chat.sendMessage).not.toHaveBeenCalled()

      await wrapper.get('.send-button').trigger('click')
      expect(fake.chat.sendMessage).toHaveBeenCalledWith('第一行')
    })

    it('还没有设置对话模型时不发送：提示原因，输入的内容留着', async () => {
      fake.hasProvider = false
      const wrapper = await mountAfterRound()
      await downButton(wrapper).trigger('click')
      await textarea(wrapper).setValue('你好')
      await textarea(wrapper).trigger('keydown', { key: 'Enter' })
      expect(fake.chat.sendMessage).not.toHaveBeenCalled()
      expect(wrapper.get('.subtitle-error').text()).toContain('还没有设置对话模型')
      expect(textarea(wrapper).element.value).toBe('你好')
    })

    it('从字幕发出的消息出错时，在字幕上显示原因，之后按设定的时间隐藏', async () => {
      const wrapper = await mountAfterRound()
      await downButton(wrapper).trigger('click')
      await textarea(wrapper).setValue('今天吃什么')
      await textarea(wrapper).trigger('keydown', { key: 'Enter' })
      await settle()

      failReply(new Error('网络连接失败'))
      await settle()
      expect(subtitleText(wrapper)).toBe('今天吃什么')
      expect(wrapper.get('.subtitle-error').text()).toBe('网络连接失败')

      await advance(5000)
      expect(isVisible(wrapper)).toBe(false)
    })

    it('消息没能加入对话时（发送前就失败了），把输入的内容放回输入框', async () => {
      fake.chat.sendMessage = vi.fn<FakeChat['sendMessage']>(async () => {
        fake.errorHooks.forEach((hook) => hook(new Error('出错了')))
        return ''
      })
      const wrapper = await mountAfterRound()
      await downButton(wrapper).trigger('click')
      await textarea(wrapper).setValue('再试一次')
      await textarea(wrapper).trigger('keydown', { key: 'Enter' })
      await settle()
      expect(textarea(wrapper).element.value).toBe('再试一次')
      expect(wrapper.get('.subtitle-error').text()).toBe('出错了')
    })

    it('输入时不会隐藏；输入框失去焦点后按设定的时间隐藏，下次进来内容还在', async () => {
      const wrapper = await mountAfterRound()
      await downButton(wrapper).trigger('click')
      await textarea(wrapper).setValue('等一下再发')
      await advance(60_000)
      expect(wrapper.find('textarea').exists()).toBe(true)

      // 切到别的程序：输入框失去焦点
      textarea(wrapper).element.blur()
      await advance(4999)
      expect(isVisible(wrapper)).toBe(true)
      await advance(1)
      expect(isVisible(wrapper)).toBe(false)

      await speakOnce()
      expect(subtitleText(wrapper)).toBe('你好呀')
      await downButton(wrapper).trigger('click')
      expect(textarea(wrapper).element.value).toBe('等一下再发')
    })

    it('输入框失去焦点、鼠标还停在字幕上时不隐藏，移开后才隐藏', async () => {
      const wrapper = await mountAfterRound()
      await downButton(wrapper).trigger('click')
      const card = wrapper.get('.subtitle-card').element
      card.getBoundingClientRect = () => ({ left: 300, top: 600, right: 900, bottom: 680, width: 600, height: 80, x: 300, y: 600, toJSON: () => ({}) })
      fake.cursor.value = { x: 500, y: 640 }
      textarea(wrapper).element.blur()
      await advance(30_000)
      expect(wrapper.find('textarea').exists()).toBe(true)

      fake.cursor.value = { x: 500, y: 200 }
      await advance(1500)
      expect(isVisible(wrapper)).toBe(false)
    })

    it('输入时开始了新的一轮回复（如语音输入）：离开输入模式，显示桌宠说的话', async () => {
      const wrapper = await mountAfterRound()
      await downButton(wrapper).trigger('click')
      await textarea(wrapper).setValue('草稿')

      fake.chat.visibleMessages.push({ role: 'user', content: '讲个笑话' })
      fake.chat.isStreaming = true
      await nextTick()
      expect(wrapper.find('textarea').exists()).toBe(false)
      // 不是从字幕发的：和以前一样，桌宠开口之前先不显示
      expect(isVisible(wrapper)).toBe(false)

      fake.chat.visibleMessages.push({ role: 'assistant', content: '有一天' })
      await nextTick()
      expect(subtitleText(wrapper)).toBe('有一天')

      fake.chat.isStreaming = false
      await nextTick()
      await downButton(wrapper).trigger('click')
      expect(textarea(wrapper).element.value).toBe('草稿')
    })
  })

  describe('一直显示', () => {
    it('说完后不会隐藏，等回复时也显示用户的消息；改回按时间隐藏后从那时开始计时', async () => {
      useSceneStore().subtitleNeverHide = true
      fake.chat.visibleMessages.push(...ROUND)
      const wrapper = mountSubtitle()
      await nextTick()
      // 一打开就显示最后一条消息
      expect(subtitleText(wrapper)).toBe('你好呀')

      await speakOnce()
      await advance(600_000)
      expect(isVisible(wrapper)).toBe(true)

      fake.chat.visibleMessages.push({ role: 'user', content: '在吗' })
      fake.chat.isStreaming = true
      await nextTick()
      expect(subtitleText(wrapper)).toBe('在吗')
      expect(wrapper.get('.subtitle-status').text()).toBe('小桃正在想…')

      fake.chat.visibleMessages.push({ role: 'assistant', content: '在的' })
      fake.chat.isStreaming = false
      await nextTick()
      expect(subtitleText(wrapper)).toBe('在的')

      useSceneStore().subtitleNeverHide = false
      await nextTick()
      await advance(4999)
      expect(isVisible(wrapper)).toBe(true)
      await advance(1)
      expect(isVisible(wrapper)).toBe(false)
    })

    it('输入框失去焦点后也一直显示', async () => {
      useSceneStore().subtitleNeverHide = true
      const wrapper = await mountAfterRound()
      await downButton(wrapper).trigger('click')
      textarea(wrapper).element.blur()
      await advance(600_000)
      expect(wrapper.find('textarea').exists()).toBe(true)
    })

    it('对话中还没有消息时直接显示输入框（不抢焦点），发出的消息接着显示在字幕上', async () => {
      useSceneStore().subtitleNeverHide = true
      const wrapper = mountSubtitle()
      await nextTick()
      expect(speaker(wrapper)).toBe('我')
      expect(textarea(wrapper).attributes('placeholder')).toBe('想对小桃说什么？')
      expect(document.activeElement).not.toBe(textarea(wrapper).element)
      expect(upButton(wrapper).attributes('disabled')).toBeDefined()
      expect(downButton(wrapper).attributes('disabled')).toBeDefined()

      await textarea(wrapper).setValue('你好')
      await textarea(wrapper).trigger('keydown', { key: 'Enter' })
      await settle()
      expect(subtitleText(wrapper)).toBe('你好')
      expect(wrapper.get('.subtitle-status').text()).toBe('小桃正在想…')
    })

    it('关闭字幕时不显示', async () => {
      const scene = useSceneStore()
      scene.subtitleNeverHide = true
      scene.showSubtitle = false
      fake.chat.visibleMessages.push(...ROUND)
      const wrapper = mountSubtitle()
      await nextTick()
      expect(isVisible(wrapper)).toBe(false)
    })
  })
})
