import type { CharacterProfile } from '@/character/types'
import { truncate } from '@/agent/utils'
import { fingerprint } from '@/character/engine'

/**
 * 由人设推导各项（人格、情绪的基准等）时共用的部分
 */

// 交给模型的人设中每一项保留的长度
const PROFILE_LENGTH = 4000

/** 人设中描述角色的部分（名字改了不用重新推导） */
function personaFields(profile: CharacterProfile): string[] {
  return [profile.personality, profile.background, profile.speakingStyle].map((field) => field.trim())
}

/** 人设有没有写描述角色的内容；什么都没写时不用请求模型 */
export function hasPersona(profile: CharacterProfile): boolean {
  return personaFields(profile).some(Boolean)
}

/** 推导依据的人设内容的指纹：性格特点、背景故事、说话风格（首尾的空白不算） */
export function personaSource(profile: CharacterProfile): string {
  return fingerprint(JSON.stringify(personaFields(profile)))
}

/** 交给模型的人设：名字和写了的各项 */
export function buildPersonaPrompt(profile: CharacterProfile): string {
  const [personality, background, speakingStyle] = personaFields(profile)
  return [
    `# 人设\n名字：${profile.name}`,
    personality && `性格特点：\n${truncate(personality, PROFILE_LENGTH)}`,
    background && `背景故事：\n${truncate(background, PROFILE_LENGTH)}`,
    speakingStyle && `说话风格：\n${truncate(speakingStyle, PROFILE_LENGTH)}`,
  ].filter(Boolean).join('\n\n')
}
