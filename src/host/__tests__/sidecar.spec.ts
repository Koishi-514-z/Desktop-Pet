import type { Mock } from 'vitest'
import type { RemoteAgent } from '@/host/remote'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 与 Agent 进程的连接：Rust 端报告的状态、WebSocket 与协议都换成测试中的，只测连接的管理（通知、断开后重新连接）

type Status = { state: 'ready', port: number, token: string } | { state: 'stopped', error?: string }

const mocks = vi.hoisted(() => ({
  status: { state: 'ready', port: 1234, token: 'secret' } as Status,
  invoke: vi.fn<(command: string) => Promise<unknown>>(),
  agents: [] as { closed: boolean, close: Mock<(error?: Error) => void> }[],
  options: [] as { clientId?: string }[],
}))

vi.mock('@/composables/desktop', () => ({ isTauri: true }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@/host', () => ({ agentHost: {} }))
vi.mock('@/utils/usage-tracking', () => ({ recordLanguageUsage: () => {} }))
vi.mock('@/host/remote', () => ({
  connectRemoteAgent: async (_channel: unknown, options: { clientId?: string }) => {
    mocks.options.push(options)
    const agent = {
      closed: false,
      close: vi.fn<(error?: Error) => void>(() => {
        agent.closed = true
      }),
    }
    mocks.agents.push(agent)
    return agent as unknown as RemoteAgent
  },
}))

class FakeSocket extends EventTarget {
  static instances: FakeSocket[] = []
  constructor(readonly url: string) {
    super()
    FakeSocket.instances.push(this)
    queueMicrotask(() => this.dispatchEvent(new Event('open')))
  }

  send() {}

  close() {
    this.dispatchEvent(new Event('close'))
  }
}

async function load() {
  vi.resetModules()
  return import('@/host/sidecar')
}

describe('与 Agent 进程的连接', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    FakeSocket.instances = []
    mocks.agents = []
    mocks.options = []
    mocks.status = { state: 'ready', port: 1234, token: 'secret' }
    mocks.invoke.mockReset().mockImplementation(async () => mocks.status)
    localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('连接上时通知（已经连接时立即通知），断开时调用清理；断开后重新连接', async () => {
    const { keepSidecarConnected, onSidecarConnect } = await load()
    const cleanup = vi.fn<() => void>()
    const listener = vi.fn<(agent: RemoteAgent) => () => void>(() => cleanup)
    onSidecarConnect(listener)

    keepSidecarConnected()
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
    expect(FakeSocket.instances[0]!.url).toBe('ws://127.0.0.1:1234/?token=secret')

    const late = vi.fn<(agent: RemoteAgent) => void>()
    onSidecarConnect(late)
    expect(late).toHaveBeenCalledWith(mocks.agents[0])

    // Agent 进程重启：连接断开，进行中的运行以出错结束，过一会儿重新连接
    FakeSocket.instances[0]!.close()
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(mocks.agents[0]!.close).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2))
    expect(listener).toHaveBeenLastCalledWith(mocks.agents[1])
  })

  it('没有连上时过一会儿再试，间隔逐次加倍；连上后恢复', async () => {
    mocks.status = { state: 'stopped', error: 'Agent 进程反复退出' }
    const { keepSidecarConnected, onSidecarConnect } = await load()
    const listener = vi.fn<(agent: RemoteAgent) => void>()
    onSidecarConnect(listener)

    keepSidecarConnected()
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.invoke).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.invoke).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.invoke).toHaveBeenCalledTimes(3)

    mocks.status = { state: 'ready', port: 1, token: 't' }
    await vi.advanceTimersByTimeAsync(8_000)
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
  })

  it('等下一次连上：已经连接时立即返回，断开后等重新连上；界面以窗口标识自己', async () => {
    const { keepSidecarConnected, nextSidecarConnection } = await load()
    keepSidecarConnected()
    const first = await nextSidecarConnection(1_000)
    expect(first).toBe(mocks.agents[0])
    expect(mocks.options[0]?.clientId).toBe('window:main')

    FakeSocket.instances[0]!.close()
    const waiting = nextSidecarConnection(60_000)
    await vi.advanceTimersByTimeAsync(2_000)
    const second = await waiting
    expect(second).toBe(mocks.agents[1])
    expect(second).not.toBe(first)
  })

  it('等下一次连上：一直没有连上时返回 null，被打断时以打断结束', async () => {
    mocks.status = { state: 'stopped', error: 'Agent 进程没有运行' }
    const { nextSidecarConnection } = await load()
    const timeout = nextSidecarConnection(5_000)
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(timeout).resolves.toBeNull()

    const controller = new AbortController()
    const aborted = nextSidecarConnection(60_000, controller.signal)
    controller.abort(new Error('用户打断了'))
    await expect(aborted).rejects.toThrow('用户打断了')
  })

  it('设置为在界面中运行时不连接', async () => {
    localStorage.setItem('debug/agent-runtime', 'local')
    const { keepSidecarConnected, sidecarAgent, sidecarEnabled } = await load()
    expect(sidecarEnabled()).toBe(false)
    keepSidecarConnected()
    expect(await sidecarAgent()).toBeNull()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
})
