import type { RemoteAgent } from '@/host/remote'
import type { McpServers, McpServerStatus } from '@/mcp/config'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { useAgentStore } from '@/stores/agent'
import { useMcpStore } from '@/stores/mcp'
import { useToolsStore } from '@/stores/tools'

// 与 Agent 进程的连接：测试中手动连接、断开
const sidecar = vi.hoisted(() => ({
  listeners: [] as ((agent: RemoteAgent) => void | (() => void))[],
  cleanups: [] as (() => void)[],
}))

vi.mock('@/host/sidecar', () => ({
  sidecarEnabled: () => true,
  onSidecarConnect: (listener: (agent: RemoteAgent) => void | (() => void)) => {
    sidecar.listeners.push(listener)
    return () => {}
  },
}))

/** Agent 进程一侧：记录收到的配置，状态由测试发出 */
function fakeAgent() {
  const statusListeners = new Set<(statuses: McpServerStatus[]) => void>()
  const configureMcp = vi.fn<RemoteAgent['configureMcp']>(async (servers) => Object.keys(servers).map((name) => ({ name, state: 'connecting' as const, tools: [] })))
  const reconnectMcp = vi.fn<RemoteAgent['reconnectMcp']>()
  const setMcpRoots = vi.fn<RemoteAgent['setMcpRoots']>()
  const agent = {
    configureMcp,
    reconnectMcp,
    setMcpRoots,
    onMcpStatus: (listener: (statuses: McpServerStatus[]) => void) => {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
  } as unknown as RemoteAgent
  return {
    agent,
    configureMcp,
    reconnectMcp,
    setMcpRoots,
    emit: (statuses: McpServerStatus[]) => {
      for (const listener of statusListeners) listener(statuses)
    },
  }
}

function connectSidecar(agent: RemoteAgent) {
  for (const listener of sidecar.listeners) {
    const cleanup = listener(agent)
    if (cleanup) sidecar.cleanups.push(cleanup)
  }
}

function disconnectSidecar() {
  for (const cleanup of sidecar.cleanups.splice(0)) cleanup()
}

const READY: McpServerStatus = {
  name: 'GitHub',
  state: 'ready',
  skill: { id: 'mcp_github', name: 'GitHub', description: '代码托管（MCP 服务器，工具：搜索仓库）' },
  tools: [{ name: 'github__search_repositories', mcpName: 'search_repositories', title: '搜索仓库' }],
}

describe('mCP 服务器的配置', () => {
  beforeEach(() => {
    localStorage.clear()
    sidecar.listeners.length = 0
    sidecar.cleanups.length = 0
    setActivePinia(createPinia())
  })

  it('连上 Agent 进程时把配置发过去，修改后再发；状态由 Agent 进程报告', async () => {
    const servers: McpServers = { GitHub: { command: 'npx', args: ['-y', 'github-mcp'] } }
    localStorage.setItem('settings/mcp/servers', JSON.stringify(servers))
    const store = useMcpStore()
    expect(store.connected).toBe(false)

    const remote = fakeAgent()
    connectSidecar(remote.agent)
    expect(store.connected).toBe(true)
    expect(remote.configureMcp).toHaveBeenCalledWith(servers)
    await vi.waitFor(() => expect(store.statusOf('GitHub')?.state).toBe('connecting'))

    remote.emit([READY])
    expect(store.statusOf('GitHub')).toEqual(READY)
    expect(store.findTool('github__search_repositories')).toEqual({ server: 'GitHub', tool: READY.tools[0] })

    store.setDisabled('GitHub', true)
    await nextTick()
    expect(remote.configureMcp).toHaveBeenLastCalledWith({ GitHub: { ...servers.GitHub, disabled: true } })

    store.reconnect('GitHub')
    expect(remote.reconnectMcp).toHaveBeenCalledWith('GitHub')
  })

  it('授权的文件夹：连接时先于配置发过去，有变化时再发', async () => {
    localStorage.setItem('settings/tools/fileRoots', JSON.stringify([{ name: '文档', path: 'D:\\Docs' }]))
    useMcpStore()
    const toolsStore = useToolsStore()
    const remote = fakeAgent()
    connectSidecar(remote.agent)
    expect(remote.setMcpRoots).toHaveBeenCalledWith([{ name: '文档', path: 'D:\\Docs' }])
    expect(remote.setMcpRoots.mock.invocationCallOrder[0]).toBeLessThan(remote.configureMcp.mock.invocationCallOrder[0]!)

    toolsStore.fileRoots = [...toolsStore.fileRoots, { name: '下载', path: 'D:\\Downloads' }]
    await nextTick()
    expect(remote.setMcpRoots).toHaveBeenLastCalledWith([{ name: '文档', path: 'D:\\Docs' }, { name: '下载', path: 'D:\\Downloads' }])
  })

  it('工具的启用与主动交互：写进配置（不重新连接），技能中只有启用的工具，主动交互只用选择了的只读工具', async () => {
    localStorage.setItem('settings/mcp/servers', JSON.stringify({ GitHub: { command: 'npx' } }))
    const store = useMcpStore()
    const remote = fakeAgent()
    connectSidecar(remote.agent)
    const tools = [
      { name: 'github__search', mcpName: 'search', readOnly: true },
      { name: 'github__create_issue', mcpName: 'create_issue' },
    ]
    remote.emit([{ ...READY, tools }])

    store.setToolEnabled('GitHub', 'create_issue', false)
    store.setToolProactive('GitHub', 'search', true)
    expect(store.servers.GitHub).toEqual({ command: 'npx', disabledTools: ['create_issue'], proactiveTools: ['search'] })
    await nextTick()
    expect(remote.configureMcp).toHaveBeenLastCalledWith({ GitHub: { command: 'npx', disabledTools: ['create_issue'], proactiveTools: ['search'] } })

    // Agent 进程按新的配置报告状态
    remote.emit([{ ...READY, tools: [{ ...tools[0]!, proactive: true }, { ...tools[1]!, disabled: true }] }])
    expect(Object.keys(store.skills[0]!.tools)).toEqual(['github__search'])
    expect(store.skills[0]!.proactiveTools).toEqual(['github__search'])

    store.setAllToolsEnabled('GitHub', false)
    expect(store.servers.GitHub?.disabledTools).toEqual(['search', 'create_issue'])
    store.setAllToolsEnabled('GitHub', true)
    store.setToolProactive('GitHub', 'search', false)
    expect(store.servers.GitHub).toEqual({ command: 'npx' })
  })

  it('保存配置文本：格式不对时报错，不修改；删除服务器', async () => {
    const store = useMcpStore()
    expect(() => store.save('{ "a": {} }')).toThrow('需要 command')
    expect(store.servers).toEqual({})

    store.save('{ "mcpServers": { "a": { "command": "npx" }, "b": { "url": "https://example.com/mcp" } } }')
    expect(Object.keys(store.servers)).toEqual(['a', 'b'])
    store.remove('a')
    expect(store.servers).toEqual({ b: { url: 'https://example.com/mcp' } })
  })

  it('连接上的服务器作为技能出现在可用的技能中（只能在 Agent 进程中使用）；断开后移除', async () => {
    const store = useMcpStore()
    const agentStore = useAgentStore()
    const remote = fakeAgent()
    connectSidecar(remote.agent)
    remote.emit([READY, { name: 'broken', state: 'failed', error: '找不到命令', tools: [] }])

    const skill = agentStore.activeSkills.find((item) => item.id === 'mcp_github')
    expect(skill).toMatchObject({ name: 'GitHub', sidecarOnly: true })
    expect(Object.keys(skill!.tools)).toEqual(['github__search_repositories'])
    expect(agentStore.getSkillById('mcp_github')?.name).toBe('GitHub')
    expect(store.skills).toHaveLength(1)

    agentStore.enabled = false
    expect(agentStore.activeSkills).toEqual([])
    agentStore.enabled = true

    disconnectSidecar()
    expect(store.connected).toBe(false)
    expect(store.statuses).toEqual([])
    expect(agentStore.activeSkills.some((item) => item.id === 'mcp_github')).toBe(false)
  })
})
