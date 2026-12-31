// @vitest-environment node
import type { LanguageModel } from 'ai'
import type { AgentHost, AudioHost, FilesHost, WebHost } from '@/agent/host'
import type { TextChannel } from '@/agent/remote/protocol'
import type { AgentServerOptions, McpService } from '@/agent/remote/server'
import type { AgentEvent, PermissionRequest, Skill } from '@/agent/types'
import type { AgentTask } from '@/host/runner'
import type { McpServers, McpServerStatus } from '@/mcp/config'
import type { ModelSpec, ModelUsageSource } from '@/utils/language-models'
import { createBirpc } from 'birpc'
import { simulateReadableStream, tool, wrapLanguageModel } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createFakeHost, rootsHost } from '@/agent/__tests__/fake-host'
import { decodeMessage, encodeMessage } from '@/agent/remote/protocol'
import { backgroundSkill } from '@/agent/skills/background'
import { serveAgent } from '@/agent/remote/server'
import { getSkillContext } from '@/agent/context'
import { UserInbox } from '@/agent/inbox'
import { buildUserInputMessage, USER_INPUT_HEADER } from '@/agent/prompts'
import { connectRemoteAgent } from '@/host/remote'
import { usageMiddleware } from '@/utils/language-models'

// 界面与 Agent 进程之间的协议：两边通过内存中的通道连接（与 WebSocket 一样，每条消息单独送达），
// 消息经过真实的编码与解码

type GenerateResult = Awaited<ReturnType<MockLanguageModelV3['doGenerate']>>
type Content = GenerateResult['content'][number]
type StreamPart = Awaited<ReturnType<MockLanguageModelV3['doStream']>>['stream'] extends ReadableStream<infer T> ? T : never
type CallOptions = Parameters<MockLanguageModelV3['doGenerate']>[0]

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
}
const reply = (content: Content[], finish: 'stop' | 'tool-calls'): GenerateResult => ({ content, finishReason: { unified: finish, raw: finish }, usage, warnings: [] })
const text = (value: string) => reply([{ type: 'text', text: value }], 'stop')
const call = (toolName: string, input: unknown) => reply([{ type: 'tool-call', toolCallId: `call-${toolName}`, toolName, input: JSON.stringify(input) }], 'tool-calls')

function toStream(result: GenerateResult): ReadableStream<StreamPart> {
  const parts: StreamPart[] = [{ type: 'stream-start', warnings: [] }]
  for (const item of result.content) {
    if (item.type === 'text') parts.push({ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: item.text }, { type: 'text-end', id: 't' })
    else if (item.type === 'tool-call') parts.push(item)
  }
  parts.push({ type: 'finish', finishReason: result.finishReason, usage: result.usage })
  return simulateReadableStream({ chunks: parts })
}

/** 依次返回预设的回复（意图识别一次生成，工具执行流式生成），记录每次调用 */
function scriptedModel(replies: GenerateResult[]) {
  const calls: CallOptions[] = []
  const next = (options: CallOptions) => {
    calls.push(options)
    const result = replies.shift()
    if (!result) throw new Error('没有更多预设的回复')
    return result
  }
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => next(options),
    doStream: async (options) => ({ stream: toStream(next(options)) }),
  })
  return { model, calls }
}

const spec = (modelId: string): ModelSpec => ({ providerId: 'test', providerName: '测试', protocol: 'openai', baseUrl: 'http://localhost', apiKey: 'key', modelId })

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

// 测试用的技能：工具通过宿主做事，宿主在界面一侧
const probeTools = {
  clip_audio: tool({
    description: '截取音频',
    inputSchema: z.object({ id: z.string() }),
    execute: async ({ id }, options) => {
      const { wav, seconds } = await getSkillContext(options).host.audio.clip(id, 10)
      return { isBytes: wav instanceof Uint8Array, bytes: Array.from(wav), seconds }
    },
  }),
  transcribe_audio: tool({
    description: '转录音频',
    inputSchema: z.object({ id: z.string() }),
    execute: async ({ id }, options) => {
      const context = getSkillContext(options)
      const progress: string[] = []
      const transcript = await context.host.audio.transcribe(id, {
        ...(context.abortSignal ? { signal: context.abortSignal } : {}),
        onProgress: (done, total) => progress.push(`${done}/${total}`),
      })
      return { text: transcript.segments.map((segment) => segment.text).join(''), progress }
    },
  }),
  search_web: tool({
    description: '搜索网页',
    inputSchema: z.object({ query: z.string() }),
    execute: async ({ query }, options) => {
      const context = getSkillContext(options)
      return context.host.web.search(query, context.abortSignal ? { signal: context.abortSignal } : {})
    },
  }),
  save_note: tool({
    description: '保存笔记',
    inputSchema: z.object({ path: z.string() }),
    execute: async ({ path }, options) => {
      const context = getSkillContext(options)
      const granted = context.requestPermission ? await context.requestPermission({ kind: 'note', title: '保存笔记', reason: '用户要求' }) : 'none'
      if (granted !== true) return { granted }
      const resolved = context.host.files.resolvePath(path)
      context.host.files.recordWrite('保存笔记', { path: resolved } as never)
      context.setStatus?.('正在保存笔记…')
      return { granted, resolved }
    },
  }),
}

const probeSkill: Skill = {
  id: 'probe',
  name: '探针',
  description: '测试跨进程的宿主调用',
  instructions: (context) => `授权的文件夹：${context.host.files.roots().map((root) => root.name).join('、')}`,
  tools: probeTools,
}

// 主动交互只能用读取信息的工具（见 proactive/skills.ts）：天气技能中只保留 get_weather
const weatherSkill: Skill = {
  id: 'weather',
  name: '天气',
  description: '查询天气',
  instructions: '查询天气',
  tools: {
    get_weather: tool({ description: '查询天气', inputSchema: z.object({}), execute: async () => ({ weather: '晴' }) }),
    set_weather_alert: tool({ description: '设置天气提醒', inputSchema: z.object({}), execute: async () => ({ ok: true }) }),
  },
}

const SERVER_SKILLS = [probeSkill, weatherSkill]

// MCP 服务器提供的技能：只在 Agent 进程中有工具，界面中只有名称与说明
const mcpSkill: Skill = {
  id: 'mcp_github',
  name: 'github',
  description: 'GitHub（MCP 服务器）',
  instructions: '使用 GitHub',
  tools: {
    github__search: tool({
      description: '搜索仓库',
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }, options) => {
        const permitted = await getSkillContext(options).requestPermission?.({ kind: 'mcp:github:search', title: '搜索仓库', reason: '测试' })
        return { items: [q], permitted }
      },
    }),
  },
}

/** Agent 进程中的 MCP 服务器：配置后返回连接中的状态，之后的变化由测试发出 */
function fakeMcp() {
  const listeners = new Set<(statuses: McpServerStatus[]) => void>()
  return {
    configure: vi.fn<McpService['configure']>((servers) => Object.keys(servers).map((name) => ({ name, state: 'connecting' as const, tools: [] }))),
    reconnect: vi.fn<McpService['reconnect']>(),
    setRoots: vi.fn<McpService['setRoots']>(),
    skills: () => [mcpSkill],
    onStatus: (listener: (statuses: McpServerStatus[]) => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit: (statuses: McpServerStatus[]) => {
      for (const listener of listeners) listener(statuses)
    },
  }
}

/** 宿主的状态：每次运行开始时读取一份发给 Agent 进程 */
function stateHost(overrides: Parameters<typeof createFakeHost>[0] = {}): AgentHost {
  return createFakeHost({
    ...overrides,
    files: { ...rootsHost([{ name: '文档', path: 'D:\\Docs' }]), ...overrides.files },
    scripts: { runtimes: () => [], ...overrides.scripts },
    office: { support: () => null, ...overrides.office },
    web: { canSearch: () => true, ...overrides.web },
    knowledge: { documents: () => [], canEmbed: () => false, ...overrides.knowledge },
    background: { tasks: () => [], ...overrides.background },
  })
}

const connections: { close: () => void }[] = []
afterEach(() => {
  for (const connection of connections.splice(0)) connection.close()
})

async function connect(host: AgentHost, models: Record<string, LanguageModel> = {}, mcp?: McpService, extra: Partial<AgentServerOptions> = {}) {
  const [serverSide, clientSide] = channelPair()
  const createModel = vi.fn<(model: ModelSpec, onUsage: (usage: unknown) => void) => LanguageModel>((model, onUsage) => wrapLanguageModel({
    // 直接调用工具时不会用到模型
    model: (models[model.modelId] ?? new MockLanguageModelV3()) as Parameters<typeof wrapLanguageModel>[0]['model'],
    middleware: usageMiddleware(onUsage),
  }))
  const server = serveAgent(serverSide, { skills: SERVER_SKILLS, createModel, ...(mcp ? { mcp } : {}), ...extra })
  const onUsage = vi.fn<(source: ModelUsageSource, usage: unknown) => void>()
  const agent = await connectRemoteAgent(clientSide, { host, onUsage })
  connections.push(server, { close: () => agent.close() })
  return { agent, server, createModel, onUsage }
}

/** 宿主调用开始时 resolve */
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** 界面一侧的技能对象（与 Agent 进程中的不是同一个对象，结果中的技能按 id 换回界面的） */
const clientSkill = (skill: Skill): Skill => ({ ...skill })

function task(overrides: Partial<AgentTask>): AgentTask {
  return { models: { executor: spec('executor') }, skills: [clientSkill(probeSkill)], messages: [{ role: 'user', content: '测试' }], ...overrides }
}

describe('消息的编码', () => {
  it('保留二进制数据、错误与参数列表中的 undefined', () => {
    const error = Object.assign(new Error('出错了'), { name: 'AbortError' })
    const decoded = decodeMessage(encodeMessage({ bytes: new Uint8Array([0, 1, 254, 255]), error, args: [1, undefined, 'x'], dropped: undefined })) as Record<string, unknown>
    expect(decoded.bytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(decoded.bytes as Uint8Array)).toEqual([0, 1, 254, 255])
    expect(decoded.error).toBeInstanceOf(Error)
    expect(decoded.error).toMatchObject({ name: 'AbortError', message: '出错了' })
    expect(decoded.args).toEqual([1, undefined, 'x'])
    expect(decoded.args as unknown[]).toHaveLength(3)
    expect('dropped' in decoded).toBe(false)
  })

  it('较大的二进制数据分段编码', () => {
    const bytes = new Uint8Array(200_000).map((_, index) => index % 256)
    const decoded = decodeMessage(encodeMessage(bytes)) as Uint8Array
    expect(decoded).toEqual(bytes)
  })

  it('普通对象中碰巧有同名的字段时不当作标记', () => {
    expect(decodeMessage(encodeMessage({ $bytes: 1, $undefined: 2 }))).toEqual({ $bytes: 1, $undefined: 2 })
  })
})

describe('在 Agent 进程中运行', () => {
  it('直接调用工具：宿主调用转给界面，二进制数据原样传回，结果中的技能换回界面的技能对象', async () => {
    const clip = vi.fn<AudioHost['clip']>(async () => ({ wav: new Uint8Array([82, 73, 70, 70, 0, 255]), seconds: 2, totalSeconds: 2, truncated: false }))
    const { agent } = await connect(stateHost({ audio: { clip } }))
    const skill = clientSkill(probeSkill)

    const result = await agent.run(task({ skills: [skill], directCall: { skillId: 'probe', toolName: 'clip_audio', input: { id: 'a1' } } }))

    expect(clip).toHaveBeenCalledWith('a1', 10)
    expect(result?.toolCalls[0]?.output).toEqual({ isBytes: true, bytes: [82, 73, 70, 70, 0, 255], seconds: 2 })
    expect(result?.skills[0]).toBe(skill)
  })

  it('宿主调用的回调与 AbortSignal：进度回调转回 Agent 进程，界面一侧收到可以使用的 AbortSignal', async () => {
    let received: AbortSignal | undefined
    const transcribe = vi.fn<AudioHost['transcribe']>(async (_id, options) => {
      received = options.signal
      options.onProgress?.(1, 2)
      options.onProgress?.(2, 2)
      return { provider: 'test', segments: [{ start: 0, end: 1, text: '你好' }, { start: 1, end: 2, text: '世界' }] }
    })
    const { agent } = await connect(stateHost({ audio: { transcribe } }))

    const result = await agent.run(task({ directCall: { skillId: 'probe', toolName: 'transcribe_audio', input: { id: 'a1' } }, abortSignal: new AbortController().signal }))

    expect(result?.toolCalls[0]?.output).toEqual({ text: '你好世界', progress: ['1/2', '2/2'] })
    expect(received).toBeInstanceOf(AbortSignal)
  })

  it('授权请求由界面回答；同步方法读取运行开始时的宿主状态，记录与进度以事件发给界面', async () => {
    const recordWrite = vi.fn<FilesHost['recordWrite']>()
    const requestPermission = vi.fn<(request: PermissionRequest) => Promise<boolean>>(async () => true)
    const setStatus = vi.fn<(status: string) => void>()
    const { agent } = await connect(stateHost({ files: { recordWrite } }))

    const result = await agent.run(task({
      directCall: { skillId: 'probe', toolName: 'save_note', input: { path: '文档/笔记.txt' } },
      requestPermission,
      setStatus,
    }))

    expect(requestPermission).toHaveBeenCalledWith({ kind: 'note', title: '保存笔记', reason: '用户要求' })
    expect(result?.toolCalls[0]?.output).toEqual({ granted: true, resolved: 'D:\\Docs\\笔记.txt' })
    await vi.waitFor(() => expect(recordWrite).toHaveBeenCalledWith('保存笔记', { path: 'D:\\Docs\\笔记.txt' }))
    await vi.waitFor(() => expect(setStatus).toHaveBeenCalledWith('正在保存笔记…'))
  })

  it('管理后台任务：Agent 进程中看到的是运行开始时的任务列表，停止时转给界面', async () => {
    const stop = vi.fn<AgentHost['background']['stop']>(async () => {})
    const host = stateHost({ background: { tasks: () => [{ id: 'a1', title: '调研开源 TTS', startedAt: 0, progress: '', steerable: true }], stop } })
    const { agent } = await connect(host, {}, undefined, { skills: [backgroundSkill] })

    const result = await agent.run(task({ skills: [backgroundSkill], directCall: { skillId: 'background', toolName: 'stop_background_task', input: { id: 'a1' } } }))
    expect(result?.toolCalls[0]?.output).toEqual({ stopped: '调研开源 TTS' })
    expect(stop).toHaveBeenCalledWith('a1')
  })

  it('界面没有提供授权请求时，Agent 进程中也没有', async () => {
    const { agent } = await connect(stateHost())
    const result = await agent.run(task({ directCall: { skillId: 'probe', toolName: 'save_note', input: { path: '文档/笔记.txt' } } }))
    expect(result?.toolCalls[0]?.output).toEqual({ granted: 'none' })
  })

  it('完整的运行：用界面指定的模型意图识别与执行，背景信息按需向界面要，事件与用量报告给界面', async () => {
    const router = scriptedModel([text('{"task": true, "skills": ["probe"], "reason": "要转录音频"}')])
    const executor = scriptedModel([call('transcribe_audio', { id: 'a1' }), text('转录完成：你好')])
    const transcribe = vi.fn<AudioHost['transcribe']>(async () => ({ provider: 'test', segments: [{ start: 0, end: 1, text: '你好' }] }))
    const { agent, createModel, onUsage } = await connect(stateHost({ audio: { transcribe } }), { router: router.model, executor: executor.model })
    const skill = clientSkill(probeSkill)
    const events: AgentEvent[] = []

    const result = await agent.run(task({
      models: { executor: spec('executor'), router: spec('router') },
      skills: [skill, clientSkill(weatherSkill)],
      background: Promise.resolve('用户住在杭州'),
      onEvent: (event) => events.push(event),
    }))

    expect(createModel.mock.calls.map(([model]) => model.modelId).sort()).toEqual(['executor', 'router'])
    expect(result).toMatchObject({ summary: '转录完成：你好', toolCalls: [{ toolName: 'transcribe_audio', output: { text: '你好', progress: [] } }] })
    expect(result?.skills).toEqual([skill])
    // 技能的使用说明中读取了宿主的状态（授权的文件夹），背景信息从界面取来
    const system = executor.calls[0]!.prompt.find((message) => message.role === 'system')?.content
    expect(system).toContain('授权的文件夹：文档')
    expect(system).toContain('用户住在杭州')
    await vi.waitFor(() => expect(events.map((event) => event.type)).toContain('tool-result'))
    expect(events.find((event) => event.type === 'skills-loaded')).toEqual({ type: 'skills-loaded', skills: [skill] })
    expect(onUsage).toHaveBeenCalledWith({ providerId: 'test', providerName: '测试', modelId: 'router' }, expect.anything())
    expect(onUsage).toHaveBeenCalledWith({ providerId: 'test', providerName: '测试', modelId: 'executor' }, expect.anything())
  })

  it('执行中补充的消息转发给 Agent 进程中的这次运行，下一次调用模型前交给模型；拒绝授权时的说明也传过去', async () => {
    const router = scriptedModel([text('{"task": true, "skills": ["probe"], "reason": "要保存笔记"}')])
    const executor = scriptedModel([call('save_note', { path: '文档/桌面.txt' }), call('save_note', { path: '文档/笔记.txt' }), text('换了个地方保存')])
    const { agent } = await connect(stateHost(), { router: router.model, executor: executor.model })
    const inbox = new UserInbox()
    const events: AgentEvent[] = []
    let asked = 0

    const result = await agent.run(task({
      models: { executor: spec('executor'), router: spec('router') },
      userInput: inbox,
      // 第一次请求授权时：补充一条消息，并拒绝、说明原因
      requestPermission: async () => {
        if (++asked > 1) return true
        inbox.push({ id: 's1', text: '别放桌面' })
        return { allowed: false, feedback: '不要放桌面' }
      },
      onEvent: (event) => events.push(event),
    }))

    expect(executor.calls).toHaveLength(3)
    expect(executor.calls[0]!.prompt.find((message) => message.role === 'system')?.content).toContain(USER_INPUT_HEADER)
    expect(JSON.stringify(executor.calls[1]!.prompt.at(-1))).toContain(JSON.stringify(buildUserInputMessage(['别放桌面'])).slice(1, -1))
    expect(result?.toolCalls[0]?.output).toMatchObject({ granted: false, userFeedback: '不要放桌面' })
    expect(result?.toolCalls[1]?.output).toMatchObject({ granted: true })
    expect(result?.summary).toBe('换了个地方保存')
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'user-input', inputs: [{ id: 's1', text: '别放桌面' }] }))
    // 运行结束后不再转发
    inbox.push({ id: 's2', text: '晚了' })
    expect(inbox.size).toBe(1)
  })

  it('主动交互：技能只保留读取信息的工具，不请求授权', async () => {
    const executor = scriptedModel([call('get_weather', {}), text('今天晴')])
    const requestPermission = vi.fn<(request: PermissionRequest) => Promise<boolean>>(async () => true)
    const { agent } = await connect(stateHost(), { executor: executor.model })

    const result = await agent.run(task({ mode: 'proactive', skills: [clientSkill(weatherSkill)], requestPermission }))

    expect(result).toMatchObject({ summary: '今天晴', toolCalls: [{ toolName: 'get_weather', output: { weather: '晴' } }] })
    expect((executor.calls[0]!.tools ?? []).map((item) => item.name)).not.toContain('set_weather_alert')
    expect(requestPermission).not.toHaveBeenCalled()
  })

  it('界面打断运行：Agent 进程中的运行被中止，进行中的宿主调用也收到中止', async () => {
    let hostSignal: AbortSignal | undefined
    const started = deferred()
    const search = vi.fn<WebHost['search']>((_query, options) => new Promise<never>((_, reject) => {
      hostSignal = options?.signal
      started.resolve()
      options?.signal?.addEventListener('abort', () => reject(new Error('搜索被中止')))
    }))
    const { agent } = await connect(stateHost({ web: { search } }))
    const controller = new AbortController()

    const running = agent.run(task({ directCall: { skillId: 'probe', toolName: 'search_web', input: { query: '天气' } }, abortSignal: controller.signal }))
    running.catch(() => {})
    await started.promise
    controller.abort()

    await vi.waitFor(() => expect(hostSignal?.aborted).toBe(true))
    await running.then(() => {}, () => {})
  })

  it('连接断开时进行中的运行以出错结束', async () => {
    const started = deferred()
    const search = vi.fn<WebHost['search']>(() => {
      started.resolve()
      return new Promise<never>(() => {})
    })
    const { agent } = await connect(stateHost({ web: { search } }))

    const running = agent.run(task({ directCall: { skillId: 'probe', toolName: 'search_web', input: { query: '天气' } } }))
    await started.promise
    agent.close(new Error('与 Agent 进程的连接断开了'))

    await expect(running).rejects.toThrow('与 Agent 进程的连接断开了')
    expect(agent.closed).toBe(true)
  })

  it('只能调用宿主的命名空间中的方法', async () => {
    const { server } = await connect(stateHost())
    await expect(server.rpc.host('1', 'files', 'constructor', [])).rejects.toThrow('宿主没有 files.constructor')
    await expect(server.rpc.host('2', 'process', 'exit', [])).rejects.toThrow('宿主没有 process.exit')
    await expect(server.rpc.host('3', 'files', 'notAMethod', [])).rejects.toThrow('files.notAMethod')
  })

  it('mCP：界面把配置发给 Agent 进程，返回当前的状态；之后的变化报告给界面', async () => {
    const mcp = fakeMcp()
    const { agent } = await connect(stateHost(), {}, mcp)
    const reports: McpServerStatus[][] = []
    const stop = agent.onMcpStatus((statuses) => reports.push(statuses))
    const servers: McpServers = { github: { command: 'npx', args: ['-y', 'github-mcp'] } }

    expect(await agent.configureMcp(servers)).toEqual([{ name: 'github', state: 'connecting', tools: [] }])
    expect(mcp.configure).toHaveBeenCalledWith(servers)

    mcp.emit([{ name: 'github', state: 'ready', tools: [] }])
    await vi.waitFor(() => expect(reports).toEqual([[{ name: 'github', state: 'ready', tools: [] }]]))
    agent.reconnectMcp('github')
    await vi.waitFor(() => expect(mcp.reconnect).toHaveBeenCalledWith('github'))
    agent.setMcpRoots([{ name: '文档', path: 'D:\\Docs' }])
    await vi.waitFor(() => expect(mcp.setRoots).toHaveBeenCalledWith([{ name: '文档', path: 'D:\\Docs' }]))

    stop()
    mcp.emit([])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(reports).toHaveLength(1)
  })

  it('mCP 服务器的技能在 Agent 进程中运行：界面中的只是名称（按 id 选择），结果中换回界面的技能对象', async () => {
    const mcp = fakeMcp()
    const requestPermission = vi.fn<(request: PermissionRequest) => Promise<boolean>>(async () => true)
    const { agent } = await connect(stateHost(), {}, mcp)
    const stub: Skill = { id: mcpSkill.id, name: mcpSkill.name, description: mcpSkill.description, instructions: '', tools: {}, sidecarOnly: true }

    const result = await agent.run(task({ skills: [stub], directCall: { skillId: mcpSkill.id, toolName: 'github__search', input: { q: 'vue' } }, requestPermission }))

    expect(result?.toolCalls[0]?.output).toEqual({ items: ['vue'], permitted: true })
    expect(result?.skills[0]).toBe(stub)
  })

  it('依赖这次运行的技能：用这次运行的请求生成，代替同名的技能', async () => {
    const runSkills = vi.fn<NonNullable<AgentServerOptions['runSkills']>>((request) => [{
      ...weatherSkill,
      tools: { get_weather: tool({ description: '查询天气', inputSchema: z.object({}), execute: async () => ({ weather: '雨', model: request.models.executor.modelId, coding: request.coding }) }) },
    }])
    const { agent } = await connect(stateHost(), {}, undefined, { runSkills })
    const coding = { model: null, command: 'D:\\Tools\\opencode.exe' }
    const result = await agent.run(task({ skills: [clientSkill(weatherSkill)], coding, directCall: { skillId: 'weather', toolName: 'get_weather', input: {} } }))

    expect(runSkills).toHaveBeenCalledTimes(1)
    // 编程设置随运行的请求发给 Agent 进程（null 表示使用编程工具自己的模型，不能丢）
    expect(result?.toolCalls[0]?.output).toEqual({ weather: '雨', model: 'executor', coding })
  })

  it('检查编程工具：转给 Agent 进程；没有提供时报告不可用', async () => {
    const codingStatus = vi.fn<NonNullable<AgentServerOptions['codingStatus']>>(async () => ({ found: true, path: 'C:\\opencode.exe', version: '1.19.6' }))
    const { agent } = await connect(stateHost(), {}, undefined, { codingStatus })
    expect(await agent.codingStatus('opencode')).toEqual({ found: true, path: 'C:\\opencode.exe', version: '1.19.6' })
    expect(codingStatus).toHaveBeenCalledWith('opencode')

    const { agent: plain } = await connect(stateHost())
    expect(await plain.codingStatus()).toEqual({ found: false, error: '这个 Agent 进程不支持编程技能' })
  })

  it('没有提供 MCP 服务器时，配置不起作用', async () => {
    const { agent } = await connect(stateHost())
    expect(await agent.configureMcp({ a: { command: 'x' } })).toEqual([])
  })

  it('协议版本不同时不连接', async () => {
    const [serverSide, clientSide] = channelPair()
    const rpc = createBirpc<object, { hello: () => { protocol: number } }>({ hello: () => ({ protocol: 999 }) }, {
      post: (data: string) => serverSide.post(data),
      on: (handler) => serverSide.on(handler),
      serialize: encodeMessage,
      deserialize: (data: string) => decodeMessage(data),
    })
    connections.push({ close: () => rpc.$close() })
    await expect(connectRemoteAgent(clientSide, { host: stateHost() })).rejects.toThrow('协议版本')
  })
})
