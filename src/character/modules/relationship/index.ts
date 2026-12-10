import type { RelationshipState } from '@/character/modules/relationship/state'
import { generateText } from 'ai'
import { defineCharacterModule } from '@/character/engine'
import { buildPersonaPrompt, hasPersona, personaSource } from '@/character/modules/persona'
import { applyRelationshipAppraisal, buildRelationshipContext, RELATIONSHIP_GUIDE } from '@/character/modules/relationship/appraisal'
import { describeRelationship } from '@/character/modules/relationship/describe'
import { parseRelationshipOrigin, RELATIONSHIP_ORIGIN_SYSTEM_PROMPT } from '@/character/modules/relationship/origin'
import {
  createRelationship,
  DEFAULT_ORIGIN,
  observeRhythm,
  rebaseRelationship,
  relaxAffection,
} from '@/character/modules/relationship/state'

/**
 * 和用户的关系：
 * - 起点：人设中的关系（如青梅竹马、刚领养的宠物），由人设得出（derive）；
 * - 熟悉度：由一起聊天的日子、聊的轮数、交心的程度算出，越往后增长越慢；
 * - 好感度：每轮由模型判断，越接近两端越难再变；闹别扭以后会随时间慢慢消气（advance）；
 * - 相处的节奏（observe，不需要模型）：认识多久、连续聊了几天、隔了多久没聊、纪念日、用户常来的时间、
 *   常找角色帮什么忙、是不是常打断角色说话；
 * - 在相处中了解到的（模型判断）：常聊的话题、相处的心得、共同的回忆和梗、彼此的称呼、对用户的印象。
 *
 * 用户自己说过的事实（喜好、计划、经历）由长期记忆（memory/）记下、按相关程度想起；
 * 这里记的是只有在相处中才能看出来的东西，而且每轮都在：用户什么时候来、爱聊什么、怎么相处最舒服
 */

// 数据结构或者判断的要求改了时加一。版本 1 是还没实现时的占位（空数据）
const VERSION = 2

export const relationshipModule = defineCharacterModule<RelationshipState>({
  key: 'relationship',
  label: '和用户的关系',
  version: VERSION,
  // 还没由人设判断出起点时，先当作素不相识
  initial: () => createRelationship(DEFAULT_ORIGIN),
  advance: (state, { now, since }) => relaxAffection(state, now - since),
  describe: describeRelationship,
  observe: (state, turn) => ({ ...state, rhythm: observeRhythm(state.rhythm, turn) }),
  appraisal: {
    guide: RELATIONSHIP_GUIDE,
    context: buildRelationshipContext,
    apply: applyRelationshipAppraisal,
  },
  derive: {
    source: personaSource,
    run: async (profile, { model, abortSignal }) => {
      if (!hasPersona(profile)) return createRelationship(DEFAULT_ORIGIN)
      const { text } = await generateText({
        model,
        system: RELATIONSHIP_ORIGIN_SYSTEM_PROMPT,
        prompt: buildPersonaPrompt(profile),
        temperature: 0,
        abortSignal,
      })
      return createRelationship(parseRelationshipOrigin(text))
    },
    // 只换起点，保留相处中积累的一切
    apply: (state, derived) => rebaseRelationship(state, derived.origin),
  },
  // 恢复初始：从起点重新开始相处
  reset: (state) => createRelationship(state.origin),
})
