import type { Skill } from '@/agent/types'
import type { RemoteAgent } from '@/host/remote'
import type { McpServerConfig, McpServers, McpServerStatus, McpToolInfo } from '@/mcp/config'
import { useLocalStorage } from '@vueuse/core'
import { dynamicTool, jsonSchema } from 'ai'
import { defineStore } from 'pinia'
import { computed, markRaw, ref, toRaw, watch } from 'vue'
import { onSidecarConnect, sidecarEnabled } from '@/host/sidecar'
import { parseMcpServers } from '@/mcp/config'
import { useToolsStore } from '@/stores/tools'

/** 界面中的 MCP 工具只用来显示名称：工具由 Agent 进程提供，在界面中运行 Agent 时不使用这些技能 */
const SIDECAR_ONLY_TOOL = dynamicTool({
  description: 'MCP 服务器的工具（只能在 Agent 进程中使用）',
  inputSchema: jsonSchema({ type: 'object', properties: {} }),
  execute: () => {
    throw new Error('MCP 服务器的工具只能在 Agent 进程中使用')
  },
})

/**
 * 状态中的技能换成界面中的技能对象：意图识别与执行在 Agent 进程中进行，界面只按 id 选择技能、显示名称，
 * 以及挑出主动交互可以使用的技能（proactiveTools）
 */
function skillOf(status: McpServerStatus): Skill | null {
  if (status.state !== 'ready' || !status.skill) return null
  const enabled = status.tools.filter((tool) => !tool.disabled)
  const proactive = enabled.filter((tool) => tool.proactive).map((tool) => tool.name)
  return markRaw({
    ...status.skill,
    instructions: '',
    tools: Object.fromEntries(enabled.map((tool) => [tool.name, SIDECAR_ONLY_TOOL])),
    sidecarOnly: true,
    ...(proactive.length ? { proactiveTools: proactive } : {}),
  })
}

/** 列表中加上或去掉一项；列表空了时去掉这个字段 */
function toggleItem(list: string[] | undefined, item: string, include: boolean): string[] | undefined {
  const rest = (list ?? []).filter((value) => value !== item)
  const next = include ? [...rest, item] : rest
  return next.length ? next : undefined
}

/**
 * MCP 服务器：配置保存在界面中，连接上 Agent 进程后发过去（以及每次修改后），
 * 由 Agent 进程启动、连接服务器，把状态报告回来（见 sidecar/mcp/）。
 * 连接上的服务器作为技能出现在技能目录中
 */
export const useMcpStore = defineStore('mcp', () => {
  const servers = useLocalStorage<McpServers>('settings/mcp/servers', {})
  const statuses = ref<McpServerStatus[]>([])
  /** 已连接 Agent 进程：MCP 服务器只能由 Agent 进程连接 */
  const connected = ref(false)
  /** 是否在桌面应用中（浏览器中没有 Agent 进程） */
  const available = sidecarEnabled()
  const toolsStore = useToolsStore()
  let agent: RemoteAgent | null = null

  /** 授权的文件夹：告诉本机运行的服务器（MCP 的 Roots） */
  function pushRoots() {
    agent?.setMcpRoots(toolsStore.fileRoots.map(({ name, path }) => ({ name, path })))
  }

  function push() {
    const target = agent
    if (!target) return
    // 响应式代理不能直接序列化；配置是普通的 JSON，复制一份发过去
    const config = JSON.parse(JSON.stringify(toRaw(servers.value))) as McpServers
    target.configureMcp(config).then(
      (result) => {
        if (agent === target) statuses.value = result
      },
      (error: unknown) => console.warn('[mcp] 无法把配置发给 Agent 进程：', error),
    )
  }

  onSidecarConnect((remote) => {
    agent = remote
    connected.value = true
    const stop = remote.onMcpStatus((next) => {
      if (agent === remote) statuses.value = next
    })
    // 先发授权的文件夹，服务器连接后来要时已经有了
    pushRoots()
    push()
    return () => {
      stop()
      if (agent !== remote) return
      agent = null
      connected.value = false
      statuses.value = []
    }
  })

  watch(servers, push, { deep: true })
  watch(() => toolsStore.fileRoots, pushRoots, { deep: true })

  const statusByName = computed(() => new Map(statuses.value.map((status) => [status.name, status])))

  /** 已连接的服务器对应的技能（Agent 的总开关与各服务器的停用由 agent store、配置处理） */
  const skills = computed<Skill[]>(() => statuses.value.flatMap((status) => skillOf(status) ?? []))

  function statusOf(name: string): McpServerStatus | undefined {
    return statusByName.value.get(name)
  }

  /** 交给模型的工具名 → 服务器与工具（显示执行过程时用） */
  const toolIndex = computed(() => new Map(statuses.value.flatMap((status) =>
    status.tools.map((tool) => [tool.name, { server: status.name, tool }] as const))))

  function findTool(name: string): { server: string, tool: McpToolInfo } | undefined {
    return toolIndex.value.get(name)
  }

  /** 解析并保存配置文本；格式不对时抛出说明问题的错误（不保存） */
  function save(text: string) {
    servers.value = parseMcpServers(text)
  }

  function update(name: string, config: McpServerConfig) {
    servers.value = { ...servers.value, [name]: config }
  }

  /** 修改一个服务器的配置中的某个字段（值为 undefined 时去掉这个字段） */
  function patch(name: string, field: 'disabledTools' | 'proactiveTools', value: string[] | undefined) {
    const config = servers.value[name]
    if (!config) return
    const { [field]: _, ...rest } = config
    update(name, value ? { ...rest, [field]: value } : rest)
  }

  /** 启用、停用一个工具（服务器中的工具名） */
  function setToolEnabled(server: string, tool: string, enabled: boolean) {
    patch(server, 'disabledTools', toggleItem(servers.value[server]?.disabledTools, tool, !enabled))
  }

  /** 启用、停用服务器的所有工具（停用时按目前报告的工具列表） */
  function setAllToolsEnabled(server: string, enabled: boolean) {
    patch(server, 'disabledTools', enabled ? undefined : statusOf(server)?.tools.map((tool) => tool.mcpName))
  }

  /** 主动交互时是否可以使用这个工具（只对服务器声明为只读的工具有效） */
  function setToolProactive(server: string, tool: string, value: boolean) {
    patch(server, 'proactiveTools', toggleItem(servers.value[server]?.proactiveTools, tool, value))
  }

  function setDisabled(name: string, disabled: boolean) {
    const config = servers.value[name]
    if (!config) return
    const { disabled: _, ...rest } = config
    update(name, disabled ? { ...rest, disabled: true } : rest)
  }

  function remove(name: string) {
    const { [name]: _, ...rest } = servers.value
    servers.value = rest
  }

  function reconnect(name: string) {
    agent?.reconnectMcp(name)
  }

  return {
    servers,
    statuses,
    connected,
    available,
    skills,
    statusOf,
    findTool,
    save,
    setDisabled,
    setToolEnabled,
    setAllToolsEnabled,
    setToolProactive,
    remove,
    reconnect,
  }
})
