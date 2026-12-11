import type { CodingAgentStatus, CodingSettings } from '@/agent/remote/protocol'
import type { RemoteAgent } from '@/host/remote'
import { useLocalStorage, watchDebounced } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { CODING_SKILL_ID, codingPermissionLabel } from '@/agent/skills/coding'
import { onSidecarConnect, sidecarEnabled } from '@/host/sidecar'
import { useAgentStore } from '@/stores/agent'
import { useModelsStore } from '@/stores/models'

/** 修改路径后，停止输入多久再检查 */
const CHECK_DEBOUNCE = 600

/**
 * 编程技能的设置：编程工具（OpenCode）的路径、使用的模型，以及已经「始终允许」的操作。
 * 编程工具由 Agent 进程运行（见 sidecar/coding/），这里只保存设置、向 Agent 进程查询编程工具是否可用
 */
export const useCodingStore = defineStore('coding', () => {
  const agentStore = useAgentStore()
  const modelsStore = useModelsStore()

  /** 使用 OpenCode 自己配置的模型（而不是「模型」页中「编程工具」的模型） */
  const useOpenCodeModel = useLocalStorage('settings/coding/useOpenCodeModel', false)
  /** OpenCode 的路径；为空时按 PATH 查找 */
  const command = useLocalStorage('settings/coding/command', '')

  /** 是否在桌面应用中（浏览器中没有 Agent 进程） */
  const available = sidecarEnabled()
  const connected = ref(false)
  const status = ref<CodingAgentStatus | null>(null)
  const checking = ref(false)
  let agent: RemoteAgent | null = null
  /** 只采用最后一次检查的结果 */
  let checkId = 0

  const skillEnabled = computed(() => agentStore.enabled && agentStore.isSkillEnabled(CODING_SKILL_ID))

  /** 向 Agent 进程查询编程工具是否可用 */
  async function check() {
    const target = agent
    if (!target) return
    const id = ++checkId
    checking.value = true
    try {
      const result = await target.codingStatus(command.value.trim() || undefined)
      if (id === checkId) status.value = result
    }
    catch (error) {
      if (id === checkId) status.value = { found: false, error: `无法检查：${error instanceof Error ? error.message : String(error)}` }
    }
    finally {
      if (id === checkId) checking.value = false
    }
  }

  onSidecarConnect((remote) => {
    agent = remote
    connected.value = true
    void check()
    return () => {
      if (agent !== remote) return
      agent = null
      connected.value = false
      checking.value = false
    }
  })

  watchDebounced(command, () => void check(), { debounce: CHECK_DEBOUNCE })

  /** 这次运行交给 Agent 进程的编程设置 */
  function runSettings(): CodingSettings {
    const settings: CodingSettings = {}
    if (useOpenCodeModel.value) {
      settings.model = null
    }
    else {
      // 「编程工具」没有单独指定时跟随工具执行的模型；解析失败时由 Agent 进程使用工具执行的模型
      const spec = modelsStore.tryResolveSpec('coding')
      if (spec) settings.model = spec
    }
    const path = command.value.trim()
    if (path) settings.command = path
    return settings
  }

  /** 已经「始终允许」的编程工具的操作 */
  const allowedPermissions = computed(() => agentStore.alwaysAllowedPermissions
    .filter((kind) => kind.startsWith('coding:'))
    .map((kind) => ({ kind, label: codingPermissionLabel(kind) })))

  function revokePermission(kind: string) {
    agentStore.setAlwaysAllowed(kind, false)
  }

  return {
    useOpenCodeModel,
    command,
    available,
    connected,
    status,
    checking,
    skillEnabled,
    check,
    runSettings,
    allowedPermissions,
    revokePermission,
  }
})
