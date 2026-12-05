import type { Skill } from '@/agent/types'
import { markRaw } from 'vue'
import { appsSkill } from '@/agent/skills/apps'
import { audioSkill } from '@/agent/skills/audio'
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
import { screenSkill } from '@/agent/skills/screen'
import { selectionSkill } from '@/agent/skills/selection'
import { tasksSkill } from '@/agent/skills/tasks'
import { weatherSkill } from '@/agent/skills/weather'
import { webSkill } from '@/agent/skills/web'

// 所有内置技能。新增技能时在这里注册即可。
// markRaw 避免 Vue 将工具（含 zod schema）转换为响应式代理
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
  filesSkill,
  officeSkill,
  scriptsSkill,
  webSkill,
  researchSkill,
  appsSkill,
  diagnosticsSkill,
  audioSkill,
].map((skill) => markRaw(skill))
