import { defineCharacterModule } from '@/character/engine'

/**
 * 角色当前正在自己做的事（如在看书、在整理桌面），随时间切换（advance），聊天时可以自然地提起。
 *
 * 占位：还没有数据，不写进说明，也不更新。实现时版本从 2 开始（版本 1 保存的是占位的空数据）
 */
export type CurrentActivityState = Record<string, never>

export const currentActivityModule = defineCharacterModule<CurrentActivityState>({
  key: 'currentActivity',
  label: '正在做的事',
  version: 1,
  initial: () => ({}),
  describe: () => '',
})
