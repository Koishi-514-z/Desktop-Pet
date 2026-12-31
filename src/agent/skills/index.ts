import type { Skill } from '@/agent/types'
import { appsSkill } from '@/agent/skills/apps'
import { audioSkill } from '@/agent/skills/audio'
import { backgroundSkill } from '@/agent/skills/background'
import { codingSkill } from '@/agent/skills/coding'
import { datetimeSkill } from '@/agent/skills/datetime'
import { diagnosticsSkill } from '@/agent/skills/diagnostics'
import { filesSkill } from '@/agent/skills/files'
import { guideSkill } from '@/agent/skills/guide'
import { imageSkill } from '@/agent/skills/image'
import { knowledgeSkill } from '@/agent/skills/knowledge'
import { memorySkill } from '@/agent/skills/memory'
import { officeSkill } from '@/agent/skills/office'
import { researchSkill } from '@/agent/skills/research'
import { scriptsSkill } from '@/agent/skills/scripts'
import { schedulesSkill } from '@/agent/skills/schedules'
import { screenSkill } from '@/agent/skills/screen'
import { selectionSkill } from '@/agent/skills/selection'
import { tasksSkill } from '@/agent/skills/tasks'
import { weatherSkill } from '@/agent/skills/weather'
import { webSkill } from '@/agent/skills/web'

// 所有内置技能。新增技能时在这里注册即可。
// 放进 Vue 的响应式状态之前需要 markRaw（见 stores/agent.ts），避免工具（含 zod schema）被转换为响应式代理
export const builtinSkills: readonly Skill[] = [
  datetimeSkill,
  weatherSkill,
  selectionSkill,
  imageSkill,
  screenSkill,
  guideSkill,
  memorySkill,
  knowledgeSkill,
  tasksSkill,
  schedulesSkill,
  filesSkill,
  officeSkill,
  scriptsSkill,
  codingSkill,
  webSkill,
  researchSkill,
  appsSkill,
  diagnosticsSkill,
  audioSkill,
]

/** 不在设置中列出、按情况自动提供的技能：有任务在后台进行时才提供「后台任务」 */
export const internalSkills: readonly Skill[] = [backgroundSkill]
