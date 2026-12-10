import type { AtomicMotionName } from '@/live2d/atomic-motions'
import { EMOTION_TAG_REGEX, normalizeEmotionTag } from '@/utils/emotion-tags'
import { MOTION_TAG_REGEX, parseMotionTag, spokenLength, stripMotionTags } from '@/utils/motion-tags'

/**
 * 一句话中的标签：念到这句话的 at（0~1，按念出的字数估计）时触发。
 * - emotion：情绪标签（如 happy、laughs），换成带同名标签的表情或做带同名标签的动作；
 * - motion：动作标签中的原子动作，同时做出。
 */
export type SpeechCue =
  | { at: number, kind: 'emotion', emotion: string }
  | { at: number, kind: 'motion', motions: AtomicMotionName[] }

/**
 * 找出一句话中的情绪标签与动作标签，按出现的顺序记下各自的位置（念到第几成时触发），播放语音时按进度触发。
 * 返回的文字去掉了动作标签（不念出来）；情绪标签留在文字中，交给语音合成决定（理解标签的服务商据此调整语气）。
 * 没有可以使用的动作的动作标签只去掉，不触发
 */
export function extractSpeechCues(text: string): { text: string, cues: SpeechCue[] } {
  const total = spokenLength(text)
  const position = (index: number) => (total > 0 ? Math.min(spokenLength(text.slice(0, index)) / total, 1) : 0)

  const found: { index: number, cue: SpeechCue }[] = []
  for (const match of text.matchAll(new RegExp(EMOTION_TAG_REGEX.source, 'gi'))) {
    found.push({ index: match.index, cue: { at: position(match.index), kind: 'emotion', emotion: normalizeEmotionTag(match[1]!) } })
  }
  for (const match of text.matchAll(new RegExp(MOTION_TAG_REGEX.source, 'gi'))) {
    const motions = parseMotionTag(match[1]!)
    if (motions.length) found.push({ index: match.index, cue: { at: position(match.index), kind: 'motion', motions } })
  }
  found.sort((a, b) => a.index - b.index)

  return { text: stripMotionTags(text), cues: found.map(({ cue }) => cue) }
}
