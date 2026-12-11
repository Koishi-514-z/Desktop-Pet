import type { AgentResult, AgentRunOptions, Skill } from '@/agent/types'
import type { RemoteAgent } from '@/host/remote'
import type { AgentTask } from '@/host/runner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RunDetachedError } from '@/host/remote'
import { resumeAgentTask, runAgentTask } from '@/host/runner'

const mocks = vi.hoisted(() => ({
  runAgent: vi.fn<(options: AgentRunOptions) => Promise<AgentResult | null>>(async () => null),
  remote: null as RemoteAgent | null,
  // 断开后重新连上的连接（null：没有连上）
  next: vi.fn<(timeout: number, signal?: AbortSignal) => Promise<RemoteAgent | null>>(async () => null),
}))

vi.mock('@/agent', () => ({ runAgent: mocks.runAgent, runProactiveAgent: mocks.runAgent }))
vi.mock('@/host', () => ({ agentHost: {} }))
vi.mock('@/host/sidecar', () => ({ sidecarAgent: async () => mocks.remote, nextSidecarConnection: mocks.next }))
vi.mock('@/utils/llm', () => ({ languageModelOf: () => ({}) }))

const builtin: Skill = { id: 'weather', name: '天气', description: '查询天气', instructions: '', tools: {} }
// MCP 服务器的技能：界面中只有名称，工具在 Agent 进程中
const mcp: Skill = { id: 'mcp_github', name: 'GitHub', description: 'GitHub', instructions: '', tools: {}, sidecarOnly: true }

function task(): AgentTask {
  return { models: { executor: { providerId: 'p', providerName: 'P', protocol: 'openai', baseUrl: 'http://localhost', apiKey: 'k', modelId: 'm' } }, skills: [builtin, mcp], messages: [] }
}

describe('运行 Agent', () => {
  beforeEach(() => {
    mocks.runAgent.mockClear()
    mocks.remote = null
    mocks.next.mockReset().mockResolvedValue(null)
  })

  it('连上 Agent 进程时在 Agent 进程中运行，所有技能（包括 MCP 服务器）都交给它', async () => {
    const run = vi.fn<RemoteAgent['run']>(async () => null)
    mocks.remote = { run } as unknown as RemoteAgent
    await runAgentTask(task())
    expect(run.mock.calls[0]![0].skills).toEqual([builtin, mcp])
    expect(mocks.runAgent).not.toHaveBeenCalled()
  })

  it('在界面中运行时，不使用只能在 Agent 进程中使用的技能', async () => {
    await runAgentTask(task())
    expect(mocks.runAgent.mock.calls[0]![0].skills).toEqual([builtin])
  })
})

describe('运行中与 Agent 进程断开了连接', () => {
  const result: AgentResult = { skills: [], toolCalls: [], displays: [], summary: '完成' }
  const detached = () => new RunDetachedError('run-1', 3, new Error('与 Agent 进程的连接断开了'))

  beforeEach(() => {
    mocks.next.mockReset().mockResolvedValue(null)
  })

  it('重新连上后接回运行，从收到的最后一条事件之后继续；标记随运行交给 Agent 进程', async () => {
    const run = vi.fn<RemoteAgent['run']>(async () => {
      throw detached()
    })
    mocks.remote = { run } as unknown as RemoteAgent
    const attach = vi.fn<RemoteAgent['attach']>(async () => result)
    mocks.next.mockResolvedValue({ attach } as unknown as RemoteAgent)
    const current = task()

    await expect(runAgentTask(current, { tag: 'session-1' })).resolves.toBe(result)
    expect(run).toHaveBeenCalledWith(current, { tag: 'session-1' })
    expect(attach).toHaveBeenCalledWith('run-1', current, 3)
  })

  it('一直没有重新连上时出错', async () => {
    mocks.remote = { run: async () => { throw detached() } } as unknown as RemoteAgent
    await expect(runAgentTask(task())).rejects.toThrow('与 Agent 进程的连接断开了')
  })

  it('等待重新连接时被打断：以打断结束，连上后告诉 Agent 进程打断这次运行', async () => {
    mocks.remote = { run: async () => { throw detached() } } as unknown as RemoteAgent
    const cancel = vi.fn<RemoteAgent['cancel']>()
    const controller = new AbortController()
    mocks.next.mockImplementation((_timeout, signal) => signal
      ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
      : Promise.resolve({ cancel } as unknown as RemoteAgent))

    const running = runAgentTask({ ...task(), abortSignal: controller.signal })
    await vi.waitFor(() => expect(mocks.next).toHaveBeenCalled())
    controller.abort(new Error('用户打断了'))

    await expect(running).rejects.toThrow('用户打断了')
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith('run-1'))
  })

  it('接回界面刷新前开始的运行', async () => {
    const attach = vi.fn<RemoteAgent['attach']>(async () => result)
    mocks.remote = { attach } as unknown as RemoteAgent
    const current = task()
    await expect(resumeAgentTask('run-0', current)).resolves.toBe(result)
    expect(attach).toHaveBeenCalledWith('run-0', current)

    mocks.remote = null
    await expect(resumeAgentTask('run-0', current)).rejects.toThrow('没有连上 Agent 进程')
  })
})
