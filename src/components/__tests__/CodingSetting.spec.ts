import type { RemoteAgent } from '@/host/remote'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { CODING_SKILL_ID } from '@/agent/skills/coding'

// 与 Agent 进程的连接：测试中手动连接
const sidecar = vi.hoisted(() => ({ listeners: [] as ((agent: RemoteAgent) => void | (() => void))[] }))
vi.mock('@/host/sidecar', () => ({
  sidecarEnabled: () => true,
  onSidecarConnect: (listener: (agent: RemoteAgent) => void | (() => void)) => {
    sidecar.listeners.push(listener)
    return () => {}
  },
}))
// 「编程工具」现在使用的模型
vi.mock('@/stores/models', () => ({
  useModelsStore: () => ({
    resolveTarget: () => ({ provider: { name: 'DeepSeek' }, modelId: 'deepseek-chat', from: 'chat' }),
    tryResolveSpec: () => null,
  }),
}))

import CodingSetting from '@/components/settings/CodingSetting.vue'
import { useAgentStore } from '@/stores/agent'
import { useCodingStore } from '@/stores/coding'

function connect(codingStatus: RemoteAgent['codingStatus']) {
  const agent = { codingStatus, onMcpStatus: () => () => {}, configureMcp: async () => [], setMcpRoots: () => {} } as unknown as RemoteAgent
  for (const listener of sidecar.listeners) listener(agent)
}

async function settle() {
  await vi.waitFor(() => expect(useCodingStore().checking).toBe(false))
  await nextTick()
}

describe('编程设置', () => {
  beforeEach(() => {
    localStorage.clear()
    sidecar.listeners.length = 0
    setActivePinia(createPinia())
  })

  it('连上 Agent 进程后显示 OpenCode 的版本与位置，可以重新检查', async () => {
    const wrapper = mount(CodingSetting)
    expect(wrapper.find('.status').text()).toContain('连上 Agent 进程后检查')
    expect(wrapper.find('.tile-summary').exists()).toBe(false)

    const codingStatus = vi.fn<RemoteAgent['codingStatus']>(async () => ({ found: true, path: 'C:\\npm\\opencode.exe', version: '1.19.6' }))
    connect(codingStatus)
    await settle()
    expect(wrapper.get('.tile-summary').text()).toBe('OpenCode 1.19.6')
    expect(wrapper.get('.status').classes()).toContain('ready')
    expect(wrapper.get('.status .path').text()).toBe('C:\\npm\\opencode.exe')

    await wrapper.get('.status button').trigger('click')
    await settle()
    expect(codingStatus).toHaveBeenCalledTimes(2)
  })

  it('没有找到 OpenCode 时显示原因', async () => {
    const wrapper = mount(CodingSetting)
    connect(async () => ({ found: false, error: '没有找到 OpenCode：请先安装（npm install -g opencode-ai）' }))
    await settle()
    expect(wrapper.get('.tile-summary').text()).toBe('没有找到 OpenCode')
    expect(wrapper.get('.tile-summary').classes()).toContain('warn')
    expect(wrapper.get('.status').text()).toContain('npm install -g opencode-ai')
  })

  it('路径与模型的设置', async () => {
    const wrapper = mount(CodingSetting)
    const store = useCodingStore()
    await wrapper.get('input.field').setValue('D:\\Tools\\opencode.exe')
    expect(store.command).toBe('D:\\Tools\\opencode.exe')

    expect(wrapper.text()).toContain('现在是 DeepSeek · deepseek-chat')
    await wrapper.get('.toggle-setting input[type="checkbox"]').setValue(true)
    expect(store.useOpenCodeModel).toBe(true)
    expect(wrapper.text()).toContain('使用你在 OpenCode 中登录或配置的模型')
  })

  it('列出始终允许的操作，可以改回每次询问；技能没有启用时提示', async () => {
    const agentStore = useAgentStore()
    agentStore.setAlwaysAllowed('coding:execute:npm', true)
    agentStore.setAlwaysAllowed('coding:edit', true)
    agentStore.setSkillEnabled(CODING_SKILL_ID, false)
    const wrapper = mount(CodingSetting)
    expect(wrapper.text()).toContain('「编程」技能没有启用')
    expect(wrapper.findAll('.permission').map((item) => item.find('span').text())).toEqual(['运行 npm 命令', '修改项目中的文件'])

    await wrapper.get('.permission button').trigger('click')
    expect(agentStore.isAlwaysAllowed('coding:execute:npm')).toBe(false)
    expect(wrapper.findAll('.permission')).toHaveLength(1)
  })
})
