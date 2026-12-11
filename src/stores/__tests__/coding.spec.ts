import type { CodingAgentStatus } from '@/agent/remote/protocol'
import type { RemoteAgent } from '@/host/remote'
import type { ModelRole } from '@/stores/models'
import type { ModelSpec } from '@/utils/language-models'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAgentStore } from '@/stores/agent'
import { useCodingStore } from '@/stores/coding'

// 与 Agent 进程的连接：测试中手动连接、断开
const sidecar = vi.hoisted(() => ({
  listeners: [] as ((agent: RemoteAgent) => void | (() => void))[],
  cleanups: [] as (() => void)[],
}))

// 各部分的模型：「编程工具」解析出的模型由测试指定
const models = vi.hoisted(() => ({ coding: null as ModelSpec | null, roles: [] as ModelRole[] }))
vi.mock('@/stores/models', () => ({
  useModelsStore: () => ({
    tryResolveSpec: (role: ModelRole) => {
      models.roles.push(role)
      return role === 'coding' ? models.coding : null
    },
  }),
}))

vi.mock('@/host/sidecar', () => ({
  sidecarEnabled: () => true,
  onSidecarConnect: (listener: (agent: RemoteAgent) => void | (() => void)) => {
    sidecar.listeners.push(listener)
    return () => {}
  },
}))

function connectSidecar(codingStatus: RemoteAgent['codingStatus']) {
  // MCP store（agent store 用到）也会在连接时发配置
  const agent = { codingStatus, onMcpStatus: () => () => {}, configureMcp: async () => [], setMcpRoots: () => {} } as unknown as RemoteAgent
  for (const listener of sidecar.listeners) {
    const cleanup = listener(agent)
    if (cleanup) sidecar.cleanups.push(cleanup)
  }
}

function disconnectSidecar() {
  for (const cleanup of sidecar.cleanups.splice(0)) cleanup()
}

const READY: CodingAgentStatus = { found: true, path: 'C:\\opencode.exe', version: '1.19.6' }

describe('编程技能的设置', () => {
  beforeEach(() => {
    localStorage.clear()
    sidecar.listeners.length = 0
    sidecar.cleanups.length = 0
    models.coding = null
    models.roles.length = 0
    setActivePinia(createPinia())
  })

  it('连上 Agent 进程时检查 OpenCode；修改路径后（停止输入一会儿）再检查', async () => {
    vi.useFakeTimers()
    try {
      const store = useCodingStore()
      expect(store.connected).toBe(false)
      const codingStatus = vi.fn<RemoteAgent['codingStatus']>(async (command) => command ? { found: false, error: `找不到「${command}」，请检查路径` } : READY)
      connectSidecar(codingStatus)
      expect(store.connected).toBe(true)
      await vi.waitFor(() => expect(store.status).toEqual(READY))
      expect(codingStatus).toHaveBeenCalledWith(undefined)

      store.command = '  D:\\Tools\\opencode.exe '
      await vi.advanceTimersByTimeAsync(1_000)
      expect(codingStatus).toHaveBeenLastCalledWith('D:\\Tools\\opencode.exe')
      expect(store.status?.found).toBe(false)

      disconnectSidecar()
      expect(store.connected).toBe(false)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('检查出错时显示原因', async () => {
    const store = useCodingStore()
    connectSidecar(async () => {
      throw new Error('连接断开了')
    })
    await vi.waitFor(() => expect(store.status).toEqual({ found: false, error: '无法检查：连接断开了' }))
    expect(store.checking).toBe(false)
  })

  it('运行设置：默认用「编程工具」的模型（跟随工具执行），可以改用 OpenCode 自己的模型；带上路径', () => {
    const store = useCodingStore()
    // 解析不出模型（如没有配置服务商）时不指定，由 Agent 进程使用工具执行的模型
    expect(store.runSettings()).toEqual({})

    const coder: ModelSpec = { providerId: 'p', providerName: 'P', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', modelId: 'coder' }
    models.coding = coder
    expect(store.runSettings()).toEqual({ model: coder })
    expect(models.roles).toContain('coding')

    store.useOpenCodeModel = true
    store.command = ' D:\\Tools\\opencode.exe '
    expect(store.runSettings()).toEqual({ model: null, command: 'D:\\Tools\\opencode.exe' })
  })

  it('列出已经始终允许的编程工具的操作，可以改回每次询问', () => {
    const agentStore = useAgentStore()
    for (const kind of ['coding:edit', 'coding:execute:npm', 'screen-capture', 'coding:fetch']) agentStore.setAlwaysAllowed(kind, true)
    const store = useCodingStore()
    expect(store.allowedPermissions).toEqual([
      { kind: 'coding:edit', label: '修改项目中的文件' },
      { kind: 'coding:execute:npm', label: '运行 npm 命令' },
      { kind: 'coding:fetch', label: '访问网页' },
    ])
    store.revokePermission('coding:execute:npm')
    expect(agentStore.isAlwaysAllowed('coding:execute:npm')).toBe(false)
    expect(agentStore.isAlwaysAllowed('screen-capture')).toBe(true)
  })
})
