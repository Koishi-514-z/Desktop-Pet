import type { AllowedScope } from '@/agent/permissions'
import type { PermissionRequest, PermissionScope, Skill } from '@/agent/types'
import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, markRaw } from 'vue'
import { sameScope, scopeAllows } from '@/agent/permissions'
import { builtinSkills, internalSkills } from '@/agent/skills'
import { APPS_CLOSE_PERMISSION } from '@/agent/skills/apps'
import { TASKS_DELETE_PERMISSION } from '@/agent/skills/tasks'
import { useMcpStore } from '@/stores/mcp'

/**
 * 可以整类「始终允许」、在授权设置的列表中显示的权限类型。
 * 查看屏幕有单独的开关，MCP 工具与编程工具在各自的设置中列出
 */
const LISTED_PERMISSIONS: Record<string, string> = {
  [APPS_CLOSE_PERMISSION]: '关闭窗口',
  [TASKS_DELETE_PERMISSION]: '删除待办',
}

// Agent 设置：总开关与各技能的启用状态
export const useAgentStore = defineStore('agent', () => {
  // 是否启用 Agent；关闭后每条消息都直接由 LLM 闲聊回复，省去一次意图识别请求
  const enabled = useLocalStorage('settings/agent/enabled', true)
  // 记录被禁用的技能，这样新增的技能默认是启用的
  const disabledSkillIds = useLocalStorage<string[]>('settings/agent/disabledSkillIds', [])
  // 用户选择了「始终允许」的权限类型（如 screen-capture），这些请求不再询问
  const alwaysAllowedPermissions = useLocalStorage<string[]>('settings/agent/alwaysAllowedPermissions', [])
  // 只对一个范围「始终允许」的规则（如写入某个文件夹中的文件，见 PermissionRequest.scope）
  const alwaysAllowedScopes = useLocalStorage<AllowedScope[]>('settings/agent/alwaysAllowedScopes', [])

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
    return [...skills, ...mcpStore.skills, ...internalSkills].find((skill) => skill.id === id)
  }

  function isAlwaysAllowed(kind: string) {
    return alwaysAllowedPermissions.value.includes(kind)
  }

  function setAlwaysAllowed(kind: string, value: boolean) {
    const rest = alwaysAllowedPermissions.value.filter((k) => k !== kind)
    alwaysAllowedPermissions.value = value ? [...rest, kind] : rest
  }

  /** 这次授权请求是否不用再问：整类始终允许，或者在始终允许的范围内 */
  function allows(request: PermissionRequest): boolean {
    return isAlwaysAllowed(request.kind) || alwaysAllowedScopes.value.some((rule) => scopeAllows(rule, request))
  }

  /** 对一个范围始终允许 */
  function allowScope(kind: string, scope: PermissionScope) {
    const rule: AllowedScope = { kind, key: scope.key, label: scope.label, match: scope.match }
    alwaysAllowedScopes.value = [...alwaysAllowedScopes.value.filter((item) => !sameScope(item, rule)), rule]
  }

  function revokeScope(rule: AllowedScope) {
    alwaysAllowedScopes.value = alwaysAllowedScopes.value.filter((item) => !sameScope(item, rule))
  }

  // 授权设置中列出的「始终允许」：整类的（不包括有单独设置的）与只对一个范围的
  const listedPermissions = computed(() => [
    ...alwaysAllowedPermissions.value
      .filter((kind) => kind in LISTED_PERMISSIONS)
      .map((kind) => ({ id: `kind:${kind}`, label: LISTED_PERMISSIONS[kind]!, title: '', revoke: () => setAlwaysAllowed(kind, false) })),
    ...alwaysAllowedScopes.value
      .map((rule) => ({ id: `scope:${rule.kind}:${rule.match}:${rule.key}`, label: rule.label, title: rule.key, revoke: () => revokeScope(rule) })),
  ])

  return {
    enabled,
    disabledSkillIds,
    alwaysAllowedPermissions,
    alwaysAllowedScopes,
    listedPermissions,
    skills,
    activeSkills,
    isSkillEnabled,
    setSkillEnabled,
    getSkillById,
    isAlwaysAllowed,
    setAlwaysAllowed,
    allows,
    allowScope,
    revokeScope,
  }
})
