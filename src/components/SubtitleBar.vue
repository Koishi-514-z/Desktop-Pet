<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useAudioStore } from '@/stores/audio'
import { useChatStore } from '@/stores/chat'
import { useFavoritesStore } from '@/stores/favorites'
import { usePersonaStore } from '@/stores/persona'
import { useProvidersStore } from '@/stores/providers'
import { useSceneStore } from '@/stores/scene'
import { useDesktopCursor } from '@/composables/desktop'
import { stripEmotionTags } from '@/utils/emotion-tags'

const chatStore = useChatStore()
const personaStore = usePersonaStore()
const sceneStore = useSceneStore()
const audioStore = useAudioStore()
const favoritesStore = useFavoritesStore()
const providersStore = useProvidersStore()
const desktopCursor = useDesktopCursor()

const personaName = computed(() => personaStore.currentPersona?.name ?? '桌宠')

// 正在重听的收藏（在设置的「收藏」页播放）：播放期间字幕显示这句话
const replay = computed(() => audioStore.replay)

// 字幕只在非空消息之间切换（流式回复的占位消息在收到首个字符前为空，不予显示；
// 只有情绪标签、去掉后没有正文的消息同样视为空）
const messages = computed(() =>
  chatStore.visibleMessages.filter((message) => {
    const text = message.role === 'user' ? message.content : stripEmotionTags(message.content, true)
    return text.trim() !== ''
  }),
)

// 用户手动选中的消息下标；为 null 时表示跟随最新一条消息
const selectedIndex = ref<number | null>(null)
// 切换方向，决定切换动画是从上方还是下方进入
const direction = ref<'older' | 'newer'>('newer')

const following = computed(() => selectedIndex.value === null)

// 当前实际显示的消息下标（消息被删除时自动夹紧到有效范围内）
const displayIndex = computed(() => {
  const last = messages.value.length - 1
  return selectedIndex.value === null ? last : Math.min(selectedIndex.value, last)
})

const currentMessage = computed(() => messages.value[displayIndex.value])

// 当前显示的是否为正在流式生成的那条回复
const isLive = computed(
  () =>
    chatStore.isStreaming &&
    currentMessage.value?.role === 'assistant' &&
    currentMessage.value === chatStore.visibleMessages.at(-1),
)

// 桌宠的回复去掉情绪标签后再显示（流式生成中还会去掉末尾未接收完整的半截标签）；用户消息原样显示
const displayText = computed(() => {
  if (replay.value) return replay.value.text
  const message = currentMessage.value
  if (!message) return ''
  const text = message.role === 'user' ? message.content : stripEmotionTags(message.content, isLive.value)
  return text.trim()
})

// 桌宠正在说话：正在流式输出回复（已经出现文字；思考、调用工具时还没开口不算），
// 或者这一轮回复的语音还没全部播完（正在播放、等待合成都算）。语音通常在文字生成完之后还要播一会儿，
// 因此隐藏的倒计时要等最后一句语音播完才开始
const speaking = computed(() => {
  if (audioStore.isPlaying || audioStore.speechPending) return true
  const latest = messages.value.at(-1)
  return chatStore.isStreaming && latest?.role === 'assistant' && latest === chatStore.visibleMessages.at(-1)
})

// 上一轮对话已经结束：回复生成完、语音也播完了（重听收藏时不算）
const roundComplete = computed(() => !chatStore.isStreaming && !speaking.value && !replay.value)

// ===== 输入模式：一轮对话结束后，在最后一条消息上再往下切换，直接在字幕上输入消息并发送 =====

// 是否处于输入模式（用户切换进来的）
const inputMode = ref(false)
// 输入的内容：离开输入模式时保留，下次进来接着写
const draft = ref('')
const inputRef = ref<HTMLTextAreaElement>()
const inputFocused = ref(false)
// 刚从字幕发出消息、在等桌宠回复：这期间字幕保持显示，显示刚发的消息与桌宠在做什么
const awaitingOwnReply = ref(false)
// 从字幕发送失败的原因
const sendError = ref('')

// 字幕设置为一直显示
const neverHide = computed(() => sceneStore.subtitleNeverHide)

// 是否显示输入框：用户切换到了输入模式；或者字幕一直显示、对话中还没有消息（如刚开始新对话）时直接显示
const inputShown = computed(() => {
  if (replay.value) return false
  return inputMode.value || (neverHide.value && messages.value.length === 0 && !chatStore.isStreaming)
})

const speakerName = computed(() => {
  if (replay.value) return replay.value.speaker
  if (inputShown.value) return '我'
  return currentMessage.value?.role === 'user' ? '我' : personaName.value
})

// 字幕卡片的样式：重听收藏时按桌宠的回复显示，输入时按用户的消息显示
const cardRole = computed(() => {
  if (replay.value) return 'assistant'
  return inputShown.value ? 'user' : currentMessage.value?.role
})
// 切换动画的 key：重听收藏与对话中的消息各自独立
const textKey = computed(() => (replay.value ? 'replay' : `${chatStore.currentSession?.id}-${displayIndex.value}`))

// 在最后一条消息上、上一轮对话已经结束时，可以再往下切换到输入模式
const canEnterInput = computed(() => !inputShown.value && roundComplete.value && displayIndex.value === messages.value.length - 1)
const canGoOlder = computed(() => (inputShown.value ? messages.value.length > 0 : displayIndex.value > 0))
const canGoNewer = computed(() => !inputShown.value && (displayIndex.value < messages.value.length - 1 || canEnterInput.value))

function goOlder() {
  if (!canGoOlder.value) return
  sendError.value = ''
  if (inputShown.value) {
    exitInput()
    return
  }
  direction.value = 'older'
  selectedIndex.value = displayIndex.value - 1
}

function goNewer() {
  if (!canGoNewer.value) return
  sendError.value = ''
  if (canEnterInput.value) {
    enterInput()
    return
  }
  direction.value = 'newer'
  const next = displayIndex.value + 1
  // 切回最后一条时恢复跟随模式
  selectedIndex.value = next >= messages.value.length - 1 ? null : next
}

function backToLatest() {
  if (following.value) return
  direction.value = 'newer'
  selectedIndex.value = null
}

// 进入输入模式后，输入框出现时聚焦（切换动画结束后才会出现）
let focusOnMount = false

function enterInput() {
  direction.value = 'newer'
  selectedIndex.value = null
  inputMode.value = true
  focusOnMount = true
  // 输入框聚焦或鼠标停在字幕上时不会隐藏，见 scheduleHide
  if (!holding.value) scheduleHide(hideDelay())
}

function exitInput() {
  if (!inputMode.value) return
  direction.value = 'older'
  inputMode.value = false
  if (!holding.value) scheduleHide(hideDelay())
}

// 输入框随内容增高（最多三行，再多可以滚动，见样式）
function resizeInput() {
  const el = inputRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight}px`
}

watch(inputRef, (el) => {
  if (!el) return
  resizeInput()
  if (focusOnMount) {
    focusOnMount = false
    el.focus()
  }
}, { flush: 'post' })

watch(draft, () => nextTick(resizeInput))

watch(inputShown, (shown) => {
  if (shown) return
  inputFocused.value = false
  focusOnMount = false
})

function onInputBlur() {
  inputFocused.value = false
  if (inputMode.value && !holding.value) scheduleHide(hideDelay())
}

const canSend = computed(() => !!draft.value.trim() && !chatStore.isStreaming)

// 从字幕发出、还没出现在对话中的消息：没能发出去时放回输入框
let unsentContent: string | null = null

async function send() {
  const content = draft.value.trim()
  if (!content || !canSend.value) return
  // 没有对话模型时消息发不出去：输入的内容留着，设置好之后再发
  if (!providersStore.getCurrentLLMProvider()) {
    sendError.value = '还没有设置对话模型：请在「设置 → 服务商 → LLM」中填写并选用一个'
    return
  }
  sendError.value = ''
  draft.value = ''
  unsentContent = content
  awaitingOwnReply.value = true
  // 输入框保留到刚发的消息出现在字幕上（见下面对消息数量的监听），中间不会闪一下之前的回复
  try {
    await chatStore.sendMessage(content)
  }
  finally {
    awaitingOwnReply.value = false
    if (unsentContent !== null && !draft.value) draft.value = unsentContent
    unsentContent = null
  }
}

// Enter 发送，Shift + Enter 换行（输入法组字期间的 Enter 不算）；Esc 或者没有内容时按 ↑ 回到消息
function onInputKeydown(event: KeyboardEvent) {
  if (event.isComposing) return
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    send()
  }
  else if (event.key === 'Escape' || (event.key === 'ArrowUp' && !draft.value)) {
    event.preventDefault()
    // Esc 只用来离开输入模式，不再关闭其他界面（如划词工具栏）
    event.stopPropagation()
    exitInput()
  }
}

// 从字幕发出的消息出错时（如网络错误），在字幕上显示原因（对话面板可能没有打开）
const disposeErrorHook = chatStore.onError(async (error) => {
  if (awaitingOwnReply.value) sendError.value = error instanceof Error ? error.message : String(error)
})
onBeforeUnmount(disposeErrorHook)

const inputPlaceholder = computed(() => `想对${personaName.value}说什么？`)

// 字幕下方的一行小字：输入时的按键提示；等待回复时（最新的是用户的消息、桌宠还没开口）桌宠在做什么
const statusText = computed(() => {
  if (replay.value) return ''
  if (inputShown.value) return 'Enter 发送 · Shift + Enter 换行 · Esc 返回'
  if (following.value && currentMessage.value?.role === 'user' && chatStore.isStreaming) {
    return chatStore.agentStatus || `${personaName.value}正在想…`
  }
  return ''
})

// 有新消息或切换会话时，回到跟随最新消息（也会离开输入模式，显示新的消息）
watch(
  () => messages.value.length,
  (length, oldLength) => {
    if (length > oldLength) {
      direction.value = 'newer'
      selectedIndex.value = null
      inputMode.value = false
      sendError.value = ''
      unsentContent = null
    }
  },
)
watch(
  () => chatStore.currentSession?.id,
  () => {
    direction.value = 'newer'
    selectedIndex.value = null
    inputMode.value = false
    sendError.value = ''
  },
)
// 开始了新的一轮回复（如语音输入、对话面板中发了消息、提醒到时）或者重听收藏：离开输入模式，显示桌宠说的话
watch(roundComplete, (complete) => {
  if (!complete) inputMode.value = false
})

// 字幕文本区域：内容过长时可滚动，跟随模式下自动滚动到底部
const textWrapper = ref<HTMLElement>()

function scrollText(toBottom: boolean) {
  const el = textWrapper.value?.querySelector<HTMLElement>('.subtitle-text')
  if (!el) return
  el.scrollTop = toBottom ? el.scrollHeight : 0
}

function onTextEnter() {
  scrollText(following.value)
}

watch(displayText, () => {
  if (following.value) nextTick(() => scrollText(true))
})

// ===== 显示与隐藏：桌宠说话时显示，说完一段时间后自动隐藏（设置为一直显示时不隐藏） =====

// 隐藏的时间到了、鼠标却还停在字幕上（在看、或者在翻之前的消息）或者正在输入时，隔多久再看一次
const HOVER_RECHECK_MS = 1500

function hideDelay() {
  return Math.max(0, sceneStore.subtitleHideDelay) * 1000
}

// 字幕需要保持显示：桌宠正在说话，或者在等桌宠回复从字幕发出的消息
const holding = computed(() => speaking.value || awaitingOwnReply.value)

// 是否处于显示状态：开始说话时打开，说完并等待设定的时间后关闭
const active = ref(false)
let hideTimer: ReturnType<typeof setTimeout> | undefined

const cardRef = ref<HTMLElement>()

// 鼠标是否停在字幕上。桌面窗口平时是鼠标穿透的，移出字幕时网页不一定收得到 mouseleave，
// 因此有全局鼠标坐标时以它为准
function isHovering(): boolean {
  const card = cardRef.value
  if (!card) return false
  const cursor = desktopCursor.value
  if (!cursor) return card.matches(':hover')
  const rect = card.getBoundingClientRect()
  return cursor.x >= rect.left && cursor.x <= rect.right && cursor.y >= rect.top && cursor.y <= rect.bottom
}

function clearHideTimer() {
  if (hideTimer === undefined) return
  clearTimeout(hideTimer)
  hideTimer = undefined
}

function scheduleHide(delay: number) {
  clearHideTimer()
  if (neverHide.value) return
  hideTimer = setTimeout(() => {
    hideTimer = undefined
    // 又开始说话了：等说完再重新计时
    if (holding.value) return
    if (isHovering() || inputFocused.value) {
      scheduleHide(HOVER_RECHECK_MS)
      return
    }
    active.value = false
  }, delay)
}

watch(
  holding,
  (value) => {
    if (value) {
      clearHideTimer()
      active.value = true
    }
    else if (active.value) {
      scheduleHide(hideDelay())
    }
  },
  { immediate: true },
)

// 改为一直显示时不再隐藏；改回按时间隐藏时，从现在开始计时
watch(neverHide, (value) => {
  if (value) {
    clearHideTimer()
  }
  else if (!holding.value) {
    active.value = true
    scheduleHide(hideDelay())
  }
})

onBeforeUnmount(clearHideTimer)

// 跟随最新消息时，最新的是用户刚发出的消息：桌宠还没开口，先不显示（手动翻看之前的消息时照常显示）。
// 从字幕发出的消息、或者字幕一直显示时照常显示，并在下方显示桌宠在做什么；从字幕发送失败时显示失败的原因
const hiddenWhileWaiting = computed(
  () => following.value && currentMessage.value?.role === 'user' && !awaitingOwnReply.value && !neverHide.value && !sendError.value,
)

const visible = computed(() => {
  if (!sceneStore.showSubtitle || !(active.value || neverHide.value)) return false
  return !!replay.value || inputShown.value || (!!currentMessage.value && !hiddenWhileWaiting.value)
})

// 字幕隐藏后离开输入模式（输入的内容保留）
watch(visible, (value) => {
  if (!value) inputMode.value = false
})

// 正在生成回复（包括还没开口、在思考或调用工具时）或者语音还没播完时，可以打断
const canInterrupt = computed(() => speaking.value || chatStore.isStreaming)

// ===== 收藏：把喜欢的回复连同语音保存下来，在设置的「收藏」页重听 =====

// 收藏状态需要从数据库读取
favoritesStore.load().catch((error) => console.warn('[subtitle] 读取收藏失败：', error))

// 只能收藏桌宠的回复；正在说的这一条要等语音播完（否则语音还不完整）
const canFavorite = computed(() => {
  const message = currentMessage.value
  if (replay.value || inputShown.value || !message || message.role !== 'assistant') return false
  return !(speaking.value && message === messages.value.at(-1))
})
const favorited = computed(() => !!currentMessage.value && favoritesStore.isFavorited(currentMessage.value))
const favoriteSaving = computed(() => !!currentMessage.value && favoritesStore.isSaving(currentMessage.value))

// 收藏失败的原因，在按钮上短暂显示
const favoriteError = ref('')
let favoriteErrorTimer: ReturnType<typeof setTimeout> | undefined

function showFavoriteError(error: unknown) {
  favoriteError.value = error instanceof Error ? error.message : String(error)
  clearTimeout(favoriteErrorTimer)
  favoriteErrorTimer = setTimeout(() => (favoriteError.value = ''), 5000)
}

async function toggleFavorite() {
  const message = currentMessage.value
  if (!message || favoriteSaving.value) return
  favoriteError.value = ''
  try {
    if (favorited.value) await favoritesStore.unfavoriteMessage(message)
    else await favoritesStore.favoriteMessage(message)
  }
  catch (error) {
    showFavoriteError(error)
  }
}

watch(currentMessage, () => (favoriteError.value = ''))
onBeforeUnmount(() => clearTimeout(favoriteErrorTimer))

const favoriteLabel = computed(() => {
  if (favoriteSaving.value) return '收藏中…'
  if (favoriteError.value) return '收藏失败'
  return favorited.value ? '已收藏' : '收藏'
})

const favoriteTitle = computed(() => {
  if (favoriteError.value) return favoriteError.value
  return favorited.value ? '取消收藏（会删除保存的语音）' : '收藏这句话和它的语音，可以在设置的 Favorites 页重听'
})

const counterTitle = computed(() => {
  if (inputShown.value) return '在字幕上输入消息'
  return following.value ? '当前为最新消息' : '回到最新消息'
})

const newerTitle = computed(() => (canEnterInput.value ? '输入消息' : '下一条'))
</script>

<template>
  <Transition name="subtitle-fade">
    <div v-if="visible" class="subtitle">
      <div ref="cardRef" class="subtitle-card" :class="[cardRole, { composing: inputShown }]">
        <div class="speaker">
          <span class="speaker-name">{{ speakerName }}</span>
          <span v-if="replay" class="replay-badge">收藏</span>
          <span v-else-if="isLive" class="live-dot" title="正在回复"></span>
        </div>

        <div class="card-actions">
          <!-- 收藏桌宠的回复（连同语音） -->
          <button
            v-if="canFavorite"
            class="card-button favorite-button"
            :class="{ active: favorited, failed: !!favoriteError }"
            :disabled="favoriteSaving"
            :title="favoriteTitle"
            @click="toggleFavorite"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.8.85-4.2 4.1 1 5.8L12 16.9l-5.2 2.75 1-5.8-4.2-4.1 5.8-.85z" /></svg>
            {{ favoriteLabel }}
          </button>
          <!-- 重听收藏时可以停止 -->
          <button v-if="replay" class="card-button interrupt-button" title="停止重听" @click="favoritesStore.stop()">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
            停止
          </button>
          <!-- 桌宠回复时可以打断（语音对话时不用打开对话面板） -->
          <button v-else-if="canInterrupt" class="card-button interrupt-button" title="打断，不让它继续说" @click="chatStore.interrupt()">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
            打断
          </button>
        </div>

        <div ref="textWrapper" class="subtitle-body">
          <Transition :name="`subtitle-slide-${direction}`" mode="out-in" @enter="onTextEnter">
            <!-- 输入模式：直接在字幕上输入消息 -->
            <div v-if="inputShown" key="input" class="subtitle-input">
              <textarea
                ref="inputRef"
                v-model="draft"
                class="subtitle-textarea"
                rows="1"
                :placeholder="inputPlaceholder"
                @keydown="onInputKeydown"
                @focus="inputFocused = true"
                @blur="onInputBlur"
              ></textarea>
              <!-- 按下时不让输入框失去焦点 -->
              <button
                class="send-button"
                type="button"
                title="发送（Enter）"
                :disabled="!canSend"
                @mousedown.prevent
                @click="send"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.4 20.4l17.45-7.48a1 1 0 000-1.84L3.4 3.6a.99.99 0 00-1.39.91L2 9.12c0 .5.37.93.87.99L17 12 2.87 13.88c-.5.07-.87.5-.87 1l.01 4.61c0 .71.73 1.2 1.39.91z" /></svg>
              </button>
            </div>
            <!-- prettier-ignore -->
            <p v-else :key="textKey" class="subtitle-text">{{ displayText }}<span v-if="isLive && !replay" class="caret"></span></p>
          </Transition>
          <p v-if="sendError" class="subtitle-error">{{ sendError }}</p>
          <p v-else-if="statusText" class="subtitle-status">{{ statusText }}</p>
        </div>

        <nav v-if="!replay" class="subtitle-nav">
          <button
            class="nav-button"
            :title="inputShown ? '回到消息' : '上一条'"
            :disabled="!canGoOlder"
            @click="goOlder"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" /></svg>
          </button>
          <button
            class="counter"
            :class="{ detached: !following && !inputShown }"
            :title="counterTitle"
            @click="backToLatest"
          >
            <template v-if="inputShown">输入</template>
            <template v-else>{{ displayIndex + 1 }}<span class="sep">/</span>{{ messages.length }}</template>
          </button>
          <button
            class="nav-button"
            :class="{ 'to-input': canEnterInput }"
            :title="newerTitle"
            :disabled="!canGoNewer"
            @click="goNewer"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
          </button>
        </nav>
      </div>
    </div>
  </Transition>
</template>

<style scoped src="../css/SubtitleBar.css"></style>
