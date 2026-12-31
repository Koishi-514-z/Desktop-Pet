// @vitest-environment node
import type { LanguageModel } from 'ai'
import type { AgentHost, WebHost } from '@/agent/host'
import type { LocalHost } from '@/agent/remote/host'
import type { HostState, TextChannel } from '@/agent/remote/protocol'
import type { Skill, UserQuestion } from '@/agent/types'
import type { AgentTask } from '@/host/runner'
import type { ImageRef } from '@/utils/images'
import { tool } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createFakeHost, rootsHost } from '@/agent/__tests__/fake-host'
import { getSkillContext } from '@/agent/context'
import { AgentRuns } from '@/agent/remote/runs'
import { serveAgent } from '@/agent/remote/server'
import { connectRemoteAgent, RunDetachedError } from '@/host/remote'

// 运行属于 Agent 进程：界面断开后继续，重新连接（同一个界面刷新后，或者连接恢复后）接回。
// 两个连接共用 Agent 进程中的运行（与 sidecar/main.ts 相同），消息经过真实的编码与解码

/** 内存中的一对通道：一边发出的消息在之后的任务中送到另一边 */
function channelPair(): [TextChannel, TextChannel] {
  const sides = [new Set<(message: string) => void>(), new Set<(message: string) => void>()] as const
  const side = (own: Set<(message: string) => void>, other: Set<(message: string) => void>): TextChannel => ({
    post: (message) => {
      setTimeout(() => {
        for (const handler of other) handler(message)
      })
    },
    on: (handler) => own.add(handler),
    off: (handler) => own.delete(handler),
  })
  return [side(sides[0], sides[1]), side(sides[1], sides[0])]
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** 测试中控制工具的进度：started 在工具开始后 resolve，工具等 proceed */
let gates = { started: deferred(), proceed: deferred() }
/** wait 工具收到的中止原因 */
let abortReason: unknown

const slowSkill: Skill = {
  id: 'slow',
  name: '慢任务',
  description: '要做很久的任务',
  instructions: '',
  tools: {
    // 断开前报告进度、记录文件操作；断开期间继续报告；之后要问用户、要用界面的宿主
    long_task: tool({
      description: '做很久',
      inputSchema: z.object({}),
      execute: async (_input, options) => {
        const context = getSkillContext(options)
        context.setStatus?.('开始')
        context.host.files.recordWrite('第一步', { path: 'D:\\Docs\\a.txt' } as never)
        gates.started.resolve()
        await gates.proceed.promise
        context.setStatus?.('断开期间的进度')
        context.attachImages?.([{ id: 'img-1', width: 1, height: 1 }])
        context.host.files.recordWrite('断开期间', { path: 'D:\\Docs\\b.txt' } as never)
        const answer = await context.askUser?.({ question: '继续吗？' })
        const found = await context.host.web.search('天气')
        return { answer, found: found.results.length }
      },
    }),
    // 断开时还在进行的宿主调用
    search: tool({
      description: '搜索',
      inputSchema: z.object({}),
      execute: async (_input, options) => getSkillContext(options).host.web.search('天气'),
    }),
    // 问用户：断开时还没有回答
    ask: tool({
      description: '提问',
      inputSchema: z.object({}),
      execute: async (_input, options) => ({ answer: await getSkillContext(options).askUser?.({ question: '去哪里？' }) }),
    }),
    // 等到被打断
    wait: tool({
      description: '等待',
      inputSchema: z.object({}),
      execute: async (_input, options) => {
        const { abortSignal } = getSkillContext(options)
        gates.started.resolve()
        await new Promise<void>((_, reject) => abortSignal?.addEventListener('abort', () => {
          abortReason = abortSignal.reason
          reject(abortSignal.reason as Error)
        }))
      },
    }),
    // 断开期间做完
    finish: tool({
      description: '做完',
      inputSchema: z.object({}),
      execute: async (_input, options) => {
        gates.started.resolve()
        await gates.proceed.promise
        getSkillContext(options).setStatus?.('完成了')
        return { done: true }
      },
    }),
  },
}

function stateHost(overrides: Parameters<typeof createFakeHost>[0] = {}): AgentHost {
  return createFakeHost({
    ...overrides,
    files: { ...rootsHost([{ name: '文档', path: 'D:\\Docs' }]), recordWrite: () => {}, ...overrides.files },
    scripts: { runtimes: () => [], ...overrides.scripts },
    office: { support: () => null, ...overrides.office },
    web: { canSearch: () => true, ...overrides.web },
    knowledge: { documents: () => [], canEmbed: () => false, ...overrides.knowledge },
    background: { tasks: () => [], ...overrides.background },
  })
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  gates = { started: deferred(), proceed: deferred() }
  abortReason = undefined
})

/** 一个界面连接到共用运行的 Agent 进程；disconnect 模拟连接断开（如界面刷新） */
async function connect(runs: AgentRuns, host: AgentHost, options: { clientId?: string, localHost?: (state: HostState) => LocalHost } = {}) {
  const [serverSide, clientSide] = channelPair()
  const server = serveAgent(serverSide, {
    skills: [slowSkill],
    createModel: () => new MockLanguageModelV3() as unknown as LanguageModel,
    runs,
    ...(options.localHost ? { localHost: options.localHost } : {}),
  })
  const agent = await connectRemoteAgent(clientSide, { host, clientId: options.clientId ?? 'window:main' })
  const disconnect = () => {
    server.close()
    agent.close(new Error('与 Agent 进程的连接断开了'))
  }
  cleanups.push(disconnect)
  return { agent, disconnect }
}

/** 运行因为连接断开而结束：得到接回要用的 runId 与序号 */
async function detachedOf(running: Promise<unknown>): Promise<RunDetachedError> {
  const error = await running.then(() => null, (reason: unknown) => reason)
  if (!(error instanceof RunDetachedError)) throw new Error('运行没有因为连接断开而结束')
  return error
}

const spec = { providerId: 'test', providerName: '测试', protocol: 'openai' as const, baseUrl: 'http://localhost', apiKey: 'key', modelId: 'm' }

function task(toolName: string, overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    models: { executor: spec },
    skills: [{ ...slowSkill }],
    messages: [{ role: 'user', content: '测试' }],
    directCall: { skillId: 'slow', toolName, input: {} },
    ...overrides,
  }
}

describe('界面断开后运行继续', () => {
  it('重新连接后接回：补发断开期间的进度与附加的图片，暂存的记录发给新的界面；之后的提问、宿主调用交给新的界面', async () => {
    const runs = new AgentRuns()
    const first = await connect(runs, stateHost())
    const statuses: string[] = []
    // 可以用哪些回调由开始运行时决定（接回时界面提供同样的回调）
    const running = first.agent.run(task('long_task', { setStatus: (status) => statuses.push(status), attachImages: () => {}, askUser: async () => '先等等' }), { tag: 'session-1' })
    await gates.started.promise
    await vi.waitFor(() => expect(statuses).toEqual(['开始']))

    first.disconnect()
    const detached = await running.catch((error: unknown) => error)
    expect(detached).toBeInstanceOf(RunDetachedError)
    const { runId, lastSeq } = detached as RunDetachedError
    gates.proceed.resolve()

    // 新的界面（如刷新后的页面）：找到断开前开始的运行，接回
    const recordWrite = vi.fn<AgentHost['files']['recordWrite']>()
    const search = vi.fn<WebHost['search']>(async () => ({ results: [{ title: '晴', url: 'https://example.com', snippet: '晴' }] }))
    const second = await connect(runs, stateHost({ files: { recordWrite }, web: { search } }))
    await vi.waitFor(async () => expect(await second.agent.listRuns()).toEqual([{ runId, mode: 'chat', tag: 'session-1', finished: false }]))

    const resumedStatuses: string[] = []
    const images: ImageRef[] = []
    const askUser = vi.fn<(question: UserQuestion) => Promise<string | null>>(async () => '继续')
    const result = await second.agent.attach(runId, task('long_task', {
      setStatus: (status) => resumedStatuses.push(status),
      attachImages: (added) => images.push(...added),
      askUser,
    }), lastSeq)

    expect(result?.toolCalls[0]?.output).toEqual({ answer: '继续', found: 1 })
    // 断开前收到过的不再补发（进度只保留最新的一条）
    expect(resumedStatuses).toEqual(['断开期间的进度'])
    expect(images).toEqual([{ id: 'img-1', width: 1, height: 1 }])
    expect(askUser).toHaveBeenCalledWith({ question: '继续吗？' })
    expect(recordWrite).toHaveBeenCalledWith('断开期间', { path: 'D:\\Docs\\b.txt' })
    expect(search).toHaveBeenCalledTimes(1)
    // 接回之后就不再是断开的运行
    expect(await second.agent.listRuns()).toEqual([])
  })

  it('界面刷新后从头接回：补发所有的事件', async () => {
    const runs = new AgentRuns()
    const first = await connect(runs, stateHost())
    first.agent.run(task('finish', { setStatus: () => {} })).catch(() => {})
    await gates.started.promise
    first.disconnect()

    const second = await connect(runs, stateHost())
    const [detached] = await second.agent.listRuns()
    const events: string[] = []
    const statuses: string[] = []
    gates.proceed.resolve()
    const result = await second.agent.attach(detached!.runId, task('finish', { onEvent: (event) => events.push(event.type), setStatus: (status) => statuses.push(status) }))

    expect(result?.toolCalls[0]?.output).toEqual({ done: true })
    expect(events).toContain('tool-call')
    expect(statuses).toEqual(['完成了'])
  })

  it('断开期间运行结束了：结果留着，接回时直接得到', async () => {
    const runs = new AgentRuns()
    const first = await connect(runs, stateHost())
    first.agent.run(task('finish')).catch(() => {})
    await gates.started.promise
    first.disconnect()
    gates.proceed.resolve()

    const second = await connect(runs, stateHost())
    await vi.waitFor(async () => expect((await second.agent.listRuns())[0]?.finished).toBe(true))
    const [detached] = await second.agent.listRuns()
    const result = await second.agent.attach(detached!.runId, task('finish'))
    expect(result?.toolCalls[0]?.output).toEqual({ done: true })
    expect(runs.size).toBe(0)
  })

  it('断开时正在进行的宿主调用以出错结束（操作可能已经做了，不重做）；正在等的提问在接回后重新问', async () => {
    const runs = new AgentRuns()
    const searching = deferred()
    const first = await connect(runs, stateHost({
      web: {
        search: () => {
          searching.resolve()
          return new Promise<never>(() => {})
        },
      },
    }))
    const searchRun = detachedOf(first.agent.run(task('search')))
    const asking = deferred()
    const askRun = detachedOf(first.agent.run(task('ask', {
      askUser: () => {
        asking.resolve()
        return new Promise<never>(() => {})
      },
    })))
    await searching.promise
    await asking.promise
    first.disconnect()

    const second = await connect(runs, stateHost())
    const searchResult = await second.agent.attach((await searchRun).runId, task('search'))
    expect(searchResult?.toolCalls[0]?.error).toContain('与界面的连接断开了')
    const askResult = await second.agent.attach((await askRun).runId, task('ask', { askUser: async () => '杭州' }))
    expect(askResult?.toolCalls[0]?.output).toEqual({ answer: '杭州' })
  })

  it('只列出同一个界面断开前开始的运行；可以打断不再需要的', async () => {
    const runs = new AgentRuns()
    const first = await connect(runs, stateHost(), { clientId: 'window:a' })
    first.agent.run(task('wait')).catch(() => {})
    await gates.started.promise
    first.disconnect()

    const other = await connect(runs, stateHost(), { clientId: 'window:b' })
    expect(await other.agent.listRuns()).toEqual([])

    const again = await connect(runs, stateHost(), { clientId: 'window:a' })
    const [detached] = await again.agent.listRuns()
    expect(detached).toMatchObject({ mode: 'chat', finished: false })
    again.agent.cancel(detached!.runId)
    await vi.waitFor(async () => expect((await again.agent.listRuns())[0]?.finished).toBe(true))
    // 被打断的运行以中止结束
    await expect(again.agent.attach(detached!.runId, task('wait'))).rejects.toThrow(/abort/i)
  })

  it('一直没有接回时打断运行，结果过一会儿丢掉', async () => {
    const runs = new AgentRuns({ orphanTimeout: 30 })
    const first = await connect(runs, stateHost())
    const running = detachedOf(first.agent.run(task('wait')))
    await gates.started.promise
    first.disconnect()
    const { runId } = await running

    await vi.waitFor(() => expect(runs.size).toBe(0), { timeout: 1000 })
    const second = await connect(runs, stateHost())
    await expect(second.agent.attach(runId, task('wait'))).rejects.toThrow('这次运行已经不在了')
  })

  it('没有共用的运行时（每个连接自己的），断开就打断', async () => {
    const [serverSide, clientSide] = channelPair()
    const server = serveAgent(serverSide, { skills: [slowSkill], createModel: () => new MockLanguageModelV3() as unknown as LanguageModel })
    const agent = await connectRemoteAgent(clientSide, { host: stateHost() })
    const running = agent.run(task('wait')).catch(() => {})
    await gates.started.promise
    server.close()
    agent.close()
    await running
    await vi.waitFor(() => expect((abortReason as Error | undefined)?.message).toBe('与界面的连接断开了'))
  })
})

describe('Agent 进程中实现的宿主能力', () => {
  it('优先使用 Agent 进程中的实现，不转发给界面；运行开始时的宿主状态交给它', async () => {
    const runs = new AgentRuns()
    const uiSearch = vi.fn<WebHost['search']>(async () => ({ results: [] }))
    const localSearch = vi.fn<WebHost['search']>(async () => ({ results: [{ title: '本地', url: 'https://example.com', snippet: '' }] }))
    const states: HostState[] = []
    const { agent } = await connect(runs, stateHost({ web: { search: uiSearch } }), {
      localHost: (state) => {
        states.push(state)
        return { web: { search: localSearch } }
      },
    })

    const result = await agent.run(task('search'))
    expect(result?.toolCalls[0]?.output).toEqual({ results: [{ title: '本地', url: 'https://example.com', snippet: '' }] })
    expect(uiSearch).not.toHaveBeenCalled()
    expect(states[0]?.web.canSearch).toBe(true)
  })
})
