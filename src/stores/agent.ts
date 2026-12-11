import type { Skill } from '@/agent/types'
import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, markRaw } from 'vue'
import { builtinSkills } from '@/agent/skills'
import { useMcpStore } from '@/stores/mcp'

// Agent 设置：总开关与各技能的启用状态
export const useAgentStore = defineStore('agent', () => {
  // 是否启用 Agent；关闭后每条消息都直接由 LLM 闲聊回复，省去一次意图识别请求
  const enabled = useLocalStorage('settings/agent/enabled', true)
  // 记录被禁用的技能，这样新增的技能默认是启用的
  const disabledSkillIds = useLocalStorage<string[]>('settings/agent/disabledSkillIds', [])
  // 用户选择了「始终允许」的权限类型（如 screen-capture），这些请求不再询问
  const alwaysAllowedPermissions = useLocalStorage<string[]>('settings/agent/alwaysAllowedPermissions', [])

  // markRaw 避免 Vue 将工具（含 zod schema）转换为响应式代理
  const skills = builtinSkills.map((skill) => markRaw(skill))
  // 已连接的 MCP 服务器：每个服务器是一个技能，在 MCP 设置中停用
  const mcpStore = useMcpStore()

  // 本次对话可用的技能
  const activeSkills = computed<Skill[]>(() =>
    enabled.value ? [...skills.filter((skill) => !disabledSkillIds.value.includes(skill.id)), ...mcpStore.skills] : [],
  )

  function isSkillEnabled(id: string) {
    return !disabledSkillIds.value.includes(id)
  }

  function setSkillEnabled(id: string, value: boolean) {
    const rest = disabledSkillIds.value.filter((skillId) => skillId !== id)
    disabledSkillIds.value = value ? rest : [...rest, id]
  }

  function getSkillById(id: string) {
    return skills.find((skill) => skill.id === id) ?? mcpStore.skills.find((skill) => skill.id === id)
  }

  function isAlwaysAllowed(kind: string) {
    return alwaysAllowedPermissions.value.includes(kind)
  }

  function setAlwaysAllowed(kind: string, value: boolean) {
    const rest = alwaysAllowedPermissions.value.filter((k) => k !== kind)
    alwaysAllowedPermissions.value = value ? [...rest, kind] : rest
  }

  return {
    enabled,
    disabledSkillIds,
    alwaysAllowedPermissions,
    skills,
    activeSkills,
    isSkillEnabled,
    setSkillEnabled,
    getSkillById,
    isAlwaysAllowed,
    setAlwaysAllowed,
  }
})
