import type { ModelMessage } from 'ai'
import type { AudioRef } from '@/utils/attachments'
import { messageText } from '@/agent/utils'

/**
 * 消息中的音频标记「【附音频：id｜文件名｜时长】」的生成与解析。
 * 只有纯函数，Agent 可以直接使用；音频数据的读写见 audios.ts
 */

/**
 * 「音频理解」技能的 id。定义在这里而不是技能文件中：Agent 的入口按消息中的音频标记预先加载这个技能，
 * 从技能文件引用会形成循环依赖（技能 → agent store → 技能列表）
 */
export const AUDIO_SKILL_ID = 'audio'

/** 时长，如 1:05:09、3:21 */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

const AUDIO_MARKER_REGEX = /【附音频：([\w-]+)/g

/** 附加在用户消息末尾的音频标记 */
export function audioMarkers(audios: AudioRef[]): string {
  return audios
    .map((audio) => `【附音频：${audio.id}｜${audio.name}${audio.duration ? `｜${formatDuration(audio.duration)}` : ''}】`)
    .join('\n')
}

export function parseAudioIds(text: string): string[] {
  return [...text.matchAll(AUDIO_MARKER_REGEX)].map((match) => match[1]!)
}

/** 对话中最近一条带音频的用户消息中的音频 */
export function findLatestAudioIds(messages: ModelMessage[]): string[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role !== 'user') continue
    const ids = parseAudioIds(messageText(message))
    if (ids.length) return ids
  }
  return []
}
