<script setup lang="ts">
import { computed, onBeforeUnmount, toRaw, watch } from 'vue'
import Live2dModel from '@/components/Live2dModel.vue'
import {
  type PlaybackItem,
  useTextProcessingQueue,
  useSpeechGeneratingQueue,
  useAudioPlayingQueue,
  useVoiceDetectingQueue,
  useTranscriptionQueue,
} from '@/composables/queues'
import { useChatStore } from '@/stores/chat';
import { useSpeechStore } from '@/stores/speech';
import { useAudioStore } from '@/stores/audio';
import { useLive2dStore } from '@/stores/live2d';
import { THINKING_TAG } from '@/live2d/tags'
import { useLanguageStore } from '@/stores/language'
import { useMicrophoneStore } from '@/stores/microphone'
import { usePersonaStore } from '@/stores/persona'
import { useProvidersStore } from '@/stores/providers'
import { useTranscriptionStore } from '@/stores/transcription'
import { randBool } from '@/utils/math';
import { recordReplyAudio } from '@/utils/reply-audio'
import { spokenLength, stripMotionTags } from '@/utils/motion-tags'
import { extractSpeechCues, type SpeechCue } from '@/utils/speech-cues'

// 语音管线（见 composables/queues.ts）：
// 输入：麦克风 → 检测出一句句话 → 语音识别 → 发送给对话
// 输出：对话的流式回复 → 切分语句 → 语音合成 → 依次播放（念到情绪标签、动作标签的位置时换表情、做动作）
const microphoneStore = useMicrophoneStore()
const voiceDetectingQueue = useVoiceDetectingQueue()
const transcriptionStore = useTranscriptionStore()
const transcriptionQueue = useTranscriptionQueue()
const chatStore = useChatStore()
const textProcessingQueue = useTextProcessingQueue()
const speechStore = useSpeechStore()
const speechGeneratingQueue = useSpeechGeneratingQueue()
const audioStore = useAudioStore()
const audioPlayingQueue = useAudioPlayingQueue()
const live2dStore = useLive2dStore()
const languageStore = useLanguageStore()
const personaStore = usePersonaStore()
const providersStore = useProvidersStore()

// 回复中的情绪标签（如 [happy]）是否驱动带有同名标签的表情、动作（念到标签的位置时）。改为 false 即可停用
const PLAY_EMOTION_TAGS = true

// 没有语音（这句话合成失败、没有配置语音合成）时，按每个字大约念多久估计朗读时长，让表情、动作照样一个个出来
const READING_MS_PER_CHAR = 200

// 说完话后表情再停留多久才切回默认表情：最后一句话里的情绪标签可能刚换上表情
const EXPRESSION_LINGER_MS = 2500

// ===== 等待回复时的思考 =====

// 是否正在等待回复，以及这次做的带「思考中」标签的模型动作（没有时为 null）
let thinking = false
let thinkingMotion: { group: string, index: number } | null = null

// 等待回复期间：换上带「思考中」（thinking）标签的表情、做带这个标签的动作（模型有的话，在设置中打标签），
// 同时做原子动作中的思考。表情一直保持（不按时切回），直到收到回复、出错或被打断
function startThinking() {
  thinking = true
  live2dStore.playExpressionByTag(THINKING_TAG, 0)
  thinkingMotion = live2dStore.playMotionByTag(THINKING_TAG) ? { ...live2dStore.currentMotion } : null
  live2dStore.playAtomicMotion('think', { hold: Infinity })
}

// 结束思考：表情切回默认；思考的动作还没播完时平滑地回到待机动作，
// 否则它会挡住说话时情绪标签要做的动作（正在播放动作时不接受新的动作）
function stopThinking() {
  if (!thinking) return
  thinking = false
  live2dStore.playDefaultExpression()
  if (thinkingMotion) live2dStore.stopMotion(thinkingMotion)
  thinkingMotion = null
  live2dStore.stopAtomicMotion('think')
}

// ===== 输入：语音识别 =====

// 桌宠说完话后，再等一会儿才接着听，免得把自己声音的尾巴当成用户说的话
const ECHO_GUARD_MS = 400
// 识别出一句话后稍等一下再发送：这期间用户接着说的话会合并成一条消息
const SEND_DELAY_MS = 400

// 桌宠正在说话（正在播放，或者这一轮还有语音没播完）时不听，避免把自己的声音识别成用户说的话
const petSpeaking = computed(() => audioStore.isPlaying || audioStore.speechPending)
let listenAfter = 0

// 识别出来、还没发送的文字，以及还没识别完的句数
let draft = ''
let transcribing = 0
let sendTimer: ReturnType<typeof setTimeout> | undefined

// 把识别出的几句话接起来：前后都是英文单词时用空格隔开，中文直接接上
function joinTranscript(previous: string, next: string): string {
  if (!previous) return next
  return /[A-Za-z0-9]$/.test(previous) && /^[A-Za-z0-9]/.test(next) ? `${previous} ${next}` : previous + next
}

function cancelSend() {
  clearTimeout(sendTimer)
  sendTimer = undefined
}

// 用户说完、已经说的话都识别完了，才把攒下的文字作为一条消息发出去
function scheduleSend() {
  cancelSend()
  if (!draft || transcribing > 0 || voiceDetectingQueue.isSpeaking()) return
  sendTimer = setTimeout(() => {
    sendTimer = undefined
    const content = draft
    draft = ''
    void chatStore.sendMessage(content)
  }, SEND_DELAY_MS)
}

// 丢掉正在听的这句话；之前已经说完的照常识别、发送
function resetListening() {
  voiceDetectingQueue.resetQueue()
  microphoneStore.userSpeaking = false
  scheduleSend()
}

watch(petSpeaking, (speaking) => {
  if (speaking) resetListening()
  else listenAfter = performance.now() + ECHO_GUARD_MS
})

// 打开麦克风时重新测量环境噪声；关闭时丢掉正在听的这句话
watch(() => microphoneStore.isListening, (listening) => {
  if (listening) voiceDetectingQueue.resetQueue({ recalibrate: true })
  else resetListening()
})

// 向全局 store 注册的钩子在卸载时全部注销：store 是单例，组件重新挂载（如开发时的热更新）后，
// 旧组件的钩子若还在，就会驱动旧的一套队列，同一句话被重复合成、重复播放
const disposers = [
  microphoneStore.onFrame((frame: Float32Array) => {
    if (petSpeaking.value || performance.now() < listenAfter) return
    voiceDetectingQueue.enQueue(frame)
  }),

  transcriptionStore.onError(async (error: unknown) => {
    console.error(error)
  }),

  chatStore.onStart(async () => {
    resetSpeechTurn()
    textProcessingQueue.resetQueue()
    speechGeneratingQueue.resetQueue()
    audioPlayingQueue.resetQueue()
    // 新的一轮回复开始：上一轮还没播的语音已经丢弃
    audioStore.speechPending = false
    // 等待回复期间做思考的表情和动作，一直保持到收到回复（或出错、被打断）
    startThinking()
  }),

  chatStore.onFirstChunkArrived(async () => {
    stopThinking()
  }),

  chatStore.onChunk(async (delta: string) => {
    textProcessingQueue.enQueue(delta)
  }),

  chatStore.onFinish(async () => {
    textProcessingQueue.endQueue()
  }),

  chatStore.onError(async (error: unknown) => {
    console.error(error)
    stopThinking()
    // 回复中途出错时同样结束这一轮：已经送去合成的语音照常播完，最后发出结束标记
    // （否则一直等不到结束标记，字幕也就一直不会隐藏）
    textProcessingQueue.endQueue()
  }),

  chatStore.onInterrupt(async () => {
    // 打断：还没说的话全部丢掉（正在翻译、合成的语音完成后也会被丢弃），停止正在播放的这一句
    resetSpeechTurn()
    textProcessingQueue.resetQueue()
    speechGeneratingQueue.resetQueue()
    audioPlayingQueue.resetQueue()
    audioStore.stop()
    audioStore.speechPending = false
    stopThinking()
    live2dStore.playDefaultExpression()
    // 正在做的动作（等待回复时的思考、动作标签的动作）都停下，回到空闲的样子
    live2dStore.stopAtomicMotion()
  }),

  speechStore.onError(async (error: unknown) => {
    console.error(error)
  }),

  audioStore.onError(async (error: unknown) => {
    console.error(error)
  }),
]

onBeforeUnmount(() => {
  disposers.forEach((dispose) => dispose())
  // 丢弃这一套队列中尚未处理的内容，并停止它正在播放的语音（麦克风是全局的，保持打开）
  voiceDetectingQueue.resetQueue()
  transcriptionQueue.resetQueue()
  cancelSend()
  microphoneStore.userSpeaking = false
  resetSpeechTurn()
  textProcessingQueue.resetQueue()
  speechGeneratingQueue.resetQueue()
  audioPlayingQueue.resetQueue()
  audioStore.stop()
  audioStore.speechPending = false
})

voiceDetectingQueue.onSpeechStarted(() => {
  microphoneStore.userSpeaking = true
  cancelSend()
})

voiceDetectingQueue.onUtteranceDetected((utterance) => {
  transcribing++
  transcriptionQueue.enQueue(utterance)
})

voiceDetectingQueue.onSpeechEnded(() => {
  microphoneStore.userSpeaking = false
  // 太短被当作杂音丢掉时，也要把之前攒下的文字发出去
  scheduleSend()
})

transcriptionQueue.onItemReceived(async ({ data }) => {
  try {
    const text = await transcriptionStore.transcribe(data.audio)
    if (!text) throw new Error('没有识别出文字')
    return text
  }
  catch (error) {
    // 这一句会被跳过，不会再输出
    transcribing--
    scheduleSend()
    throw error
  }
})

transcriptionQueue.onItemTranscribed(async ({ data }) => {
  transcribing--
  draft = joinTranscript(draft, data)
  scheduleSend()
})

// ===== 输出：语音合成与播放 =====

// 这一轮回复中已经送去合成的文字（念的语言与显示的不同时，作为翻译的前文）
let spokenText = ''
// 取消这一轮还没完成的翻译与语音合成请求（新的一轮开始、打断、卸载时）
let speechController = new AbortController()

function resetSpeechTurn() {
  spokenText = ''
  speechController.abort()
  speechController = new AbortController()
}

// 正在说的这条回复：回复所在的会话（汇报后台任务时不一定是当前的会话）中最后一条桌宠的消息（流式输出时它就是最后一条）
function currentReply(): object | undefined {
  const latest = chatStore.sessions.find((session) => session.id === chatStore.replyingSessionId)?.messages.at(-1)
  return latest?.role === 'assistant' ? toRaw(latest) : undefined
}

textProcessingQueue.onTextProcessed((text: string) => {
  // 有话要说了：直到结束标记在播放队列中被处理之前，都算还有语音没播完
  audioStore.speechPending = true
  speechGeneratingQueue.enQueue({ type: 'speech', text, context: spokenText, owner: currentReply() })
  // 作为翻译前文时不带动作标签（不念出来，免得干扰翻译）
  spokenText += stripMotionTags(text)
})

textProcessingQueue.onEndProcessed(() => {
  speechGeneratingQueue.enQueue({ type: 'end' })
})


speechGeneratingQueue.onItemReceived(async ({ data }): Promise<PlaybackItem> => {
  if (data.type !== 'speech') return data
  // 打断后 speechController 会换成新的，这里记下这句话所属的那一轮
  const { signal } = speechController

  // 取出情绪标签、动作标签在这句话中的位置，播放到那里时换表情、做动作；动作标签不念出来
  const { text: withoutMotions, cues } = extractSpeechCues(data.text)
  // 没有语音、但有标签时，表情、动作照样出来（按估计的朗读时长依次触发）
  const cuesOnly = (): PlaybackItem => ({ type: 'cues', cues, durationMs: spokenLength(withoutMotions) * READING_MS_PER_CHAR })

  // 语音合成服务商不理解情绪标签时先去掉标签；去掉后只剩下标点（如单独的一个 [sighs]）时没有要念的，跳过这一句
  const speakable = speechStore.toSpeakableText(withoutMotions)
  if (!/[\p{L}\p{N}]/u.test(speakable)) {
    if (cues.length) return cuesOnly()
    throw new Error('这句话没有要念的内容')
  }

  try {
    // 念的语言与显示的不同时，先翻译成要念的语言（屏幕上仍显示原文）
    const text = await languageStore.toSpeechText(speakable, { context: data.context, abortSignal: signal })
    console.log('text', text)
    const audio = await speechStore.speak(text, { abortSignal: signal })
    if (!audio) {
      throw new Error('Failed to generate speech')
    }
    return { type: 'audio', audio, cues }
  }
  catch (error) {
    if (cues.length && !signal.aborted) {
      console.error(error)
      return cuesOnly()
    }
    throw error
  }
})

speechGeneratingQueue.onItemGenerated(async ({ data, sequence, originalData }) => {
  // 按顺序记下这条回复的每一句语音，在字幕上收藏时拼成一个音频文件
  if (data.type === 'audio' && originalData.type === 'speech' && originalData.owner) {
    recordReplyAudio(originalData.owner, data.audio, {
      personaName: personaStore.currentPersona?.name ?? '桌宠',
      voice: providersStore.getCurrentTTSProvider()?.name,
    })
  }
  audioPlayingQueue.enQueue(data)
})


// 情绪标签：随机换一个带有同名标签的表情或做一个动作；随机到的那一类里没有这个标签时（如只给表情打了标签）换另一类。
// 都没有（如停顿、说话方式类的标签）时什么也不做
function playEmotionTag(tag: string) {
  if (randBool(0.5)) {
    if (!live2dStore.playExpressionByTag(tag)) live2dStore.playMotionByTag(tag)
  }
  else if (!live2dStore.playMotionByTag(tag)) {
    live2dStore.playExpressionByTag(tag)
  }
}

function playCue(cue: SpeechCue) {
  if (cue.kind === 'emotion') {
    if (PLAY_EMOTION_TAGS) playEmotionTag(cue.emotion)
  }
  // 动作的强度按设置中的倍数放大（说话时动作不够明显）；关掉「说话时的动作」后不做
  else if (live2dStore.useMotionTags) {
    for (const motion of cue.motions) live2dStore.playAtomicMotion(motion, { intensity: live2dStore.motionIntensity })
  }
}

// 按这句话念到的进度（0~1）依次触发其中的标签，每个标签只触发一次
function speechCuePlayer(cues: SpeechCue[] = []) {
  let next = 0
  return (progress: number) => {
    while (next < cues.length && cues[next]!.at <= progress) {
      playCue(cues[next]!)
      next++
    }
  }
}

// 没有语音时按估计的朗读时长依次触发；打断、新的一轮回复开始时不再继续
async function playCuesWithoutAudio(cues: SpeechCue[], durationMs: number) {
  const { signal } = speechController
  const play = speechCuePlayer(cues)
  const startAt = performance.now()
  while (!signal.aborted) {
    const progress = durationMs > 0 ? (performance.now() - startAt) / durationMs : 1
    play(progress)
    if (progress >= 1) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

audioPlayingQueue.onItemReceived(async ({ data }) => {
  switch (data.type) {
    case 'audio':
      // 播放的同时，念到标签的位置时换表情、做动作
      await audioStore.play(data.audio, { onProgress: speechCuePlayer(data.cues) })
      break
    case 'cues':
      await playCuesWithoutAudio(data.cues, data.durationMs)
      break
    case 'end':
      // 结束标记排在这一轮所有语音之后：到这里语音已经全部播完（合成失败的句子会被跳过）。
      // 表情再停留一会儿才切回默认表情
      live2dStore.revertExpressionAfter(EXPRESSION_LINGER_MS)
      audioStore.speechPending = false
      break
  }
})
</script>

<template>
  <main data-passthrough>
    <Live2dModel />
  </main>
</template>
