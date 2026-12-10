import type { CharacterModule } from '@/character/types'
import { circadianModule } from '@/character/modules/circadian'
import { currentActivityModule } from '@/character/modules/current-activity'
import { emotionModule } from '@/character/modules/emotion'
import { goalsModule } from '@/character/modules/goals'
import { personalityModule } from '@/character/modules/personality'
import { preferencesModule } from '@/character/modules/preferences'
import { relationshipModule } from '@/character/modules/relationship'

/** 角色状态的各项，按这个顺序写进说明 */
export const CHARACTER_MODULES: CharacterModule[] = [
  personalityModule,
  circadianModule,
  emotionModule,
  relationshipModule,
  preferencesModule,
  currentActivityModule,
  goalsModule,
]
