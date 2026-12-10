import { defineCharacterModule } from '@/character/engine'

/**
 * 角色自己的小目标（如想学会一道菜、想让用户早点睡），会在对话中推进、达成或放弃。
 *
 * 占位：还没有数据，不写进说明，也不更新。实现时版本从 2 开始（版本 1 保存的是占位的空数据）
 */
export type GoalsState = Record<string, never>

export const goalsModule = defineCharacterModule<GoalsState>({
  key: 'goals',
  label: '小目标',
  version: 1,
  initial: () => ({}),
  describe: () => '',
})
