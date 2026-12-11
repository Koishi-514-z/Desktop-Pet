// @vitest-environment node
import type { AgentContext, InitializeRequest, PromptRequest, RequestPermissionResponse, SessionUpdate, StopReason } from '@agentclientprotocol/sdk'
import type { AcpTransport, CodingEvent, CodingPermissionRequest, CodingTurnHandlers, PermissionDecision } from '../coding/acp'
import type { CodingLaunch } from '../coding/service'
import type { ModelSpec } from '@/utils/language-models'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpClient } from '../coding/acp'
import { detectOpenCode, findOpenCode, OPENCODE_PERMISSION, openCodeConfig, openCodeEnv, resolveOpenCode } from '../coding/opencode'
import { CodingService, MAX_PROCESSES } from '../coding/service'

// 编程任务：ACP 客户端与编程工具之间的交互用 SDK 的 agent() 在内存中模拟一个编程工具，
// 不启动真正的 OpenCode（真正的 OpenCode 需要模型与网络，见 opencode.e2e.spec.ts）

const CLIENT_INFO = { name: 'desktop-pet', version: '0.0.0-test' }
const CWD = process.platform === 'win32' ? 'D:\\Projects\\demo' : '/projects/demo'

interface PromptContext {
  params: PromptRequest
  client: AgentContext
  /** 收到 session/cancel 时中止 */
  cancelled: AbortSignal
  update: (update: SessionUpdate, sessionId?: string) => Promise<void>
  permission: (title: string, kind?: 'edit' | 'execute' | 'other', sessionId?: string) => Promise<RequestPermissionResponse>
}

type PromptScript = (context: PromptContext) => Promise<StopReason>

/** 内存中的编程工具 */
function createFakeAgent(script: PromptScript) {
  const toClient = new TransformStream<Uint8Array, Uint8Array>()
  const toAgent = new TransformStream<Uint8Array, Uint8Array>()
  let exit!: (reason: string) => void
  const exited = new Promise<string>((resolve) => {
    exit = resolve
  })
  const prompts: PromptRequest[] = []
  const cancels: string[] = []
  const sessionCwds: string[] = []
  const running = new Map<string, AbortController>()
  let initialize: InitializeRequest | undefined
  let sessions = 0

  const app = agent({ name: 'fake' })
    .onRequest('initialize', ({ params }) => {
      initialize = params
      return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, agentInfo: { name: 'fake-agent', title: 'Fake', version: '1.0' } }
    })
    .onRequest('session/new', ({ params }) => {
      sessionCwds.push(params.cwd)
      return { sessionId: `s${++sessions}` }
    })
    .onRequest('session/prompt', async ({ params, client }) => {
      prompts.push(params)
      const controller = new AbortController()
      running.set(params.sessionId, controller)
      const context: PromptContext = {
        params,
        client,
        cancelled: controller.signal,
        update: (update, sessionId = params.sessionId) => client.notify('session/update', { sessionId, update }),
        permission: (title, kind = 'execute', sessionId = params.sessionId) => client.request('session/request_permission', {
          sessionId,
          toolCall: { toolCallId: `perm-${title}`, title, kind, rawInput: { command: title } },
          options: [
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
        }),
      }
      try {
        return { stopReason: await script(context) }
      }
      finally {
        running.delete(params.sessionId)
      }
    })
    .onNotification('session/cancel', ({ params }) => {
      cancels.push(params.sessionId)
      running.get(params.sessionId)?.abort()
    })
  const connection = app.connect(ndJsonStream(toClient.writable, toAgent.readable))

  const transport: AcpTransport = {
    stream: ndJsonStream(toAgent.writable, toClient.readable),
    close: vi.fn<() => Promise<void>>(async () => {
      exit('进程被结束了')
      connection.close()
    }),
    exited,
  }
  return { transport, exit, prompts, cancels, sessionCwds, initialize: () => initialize }
}

function handlers(overrides: Partial<CodingTurnHandlers> = {}): CodingTurnHandlers & { events: CodingEvent[], permissions: CodingPermissionRequest[] } {
  const events: CodingEvent[] = []
  const permissions: CodingPermissionRequest[] = []
  return {
    events,
    permissions,
    requestPermission: async (request) => {
      permissions.push(request)
      return 'allow_once'
    },
    writeTextFile: async () => {},
    readTextFile: async () => '',
    onEvent: (event) => events.push(event),
    ...overrides,
  }
}

function never(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
}

const clients: AcpClient[] = []

async function connect(script: PromptScript, options: { cancelTimeout?: number } = {}) {
  const fake = createFakeAgent(script)
  const acp = await AcpClient.connect(fake.transport, { clientInfo: CLIENT_INFO, ...options })
  clients.push(acp)
  return { fake, acp }
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((acp) => acp.close()))
})

describe('acpClient', () => {
  it('初始化时声明可以读写文件、不提供终端', async () => {
    const { fake, acp } = await connect(async () => 'end_turn')
    expect(fake.initialize()).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      clientInfo: CLIENT_INFO,
    })
    expect(acp.info?.agentInfo?.name).toBe('fake-agent')
  })

  it('运行一轮：汇总回复与工具调用，进展交给 onEvent', async () => {
    const { fake, acp } = await connect(async ({ update }) => {
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先看看' } })
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '代码。' } })
      await update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'edit', kind: 'edit', status: 'pending', locations: [{ path: `${CWD}/math.js` }] })
      await update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
        title: 'math.js',
        content: [
          { type: 'diff', path: `${CWD}/math.js`, oldText: 'a - b', newText: 'a + b' },
          { type: 'content', content: { type: 'text', text: 'Edit applied successfully.' } },
        ],
      })
      await update({ sessionUpdate: 'plan', entries: [{ content: '修复 add', status: 'completed', priority: 'high' }] })
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '改好了。' } })
      return 'end_turn'
    })
    const session = await acp.newSession(CWD)
    expect(fake.sessionCwds).toEqual([CWD])

    const turn = handlers()
    const result = await session.prompt('修复 add', turn)
    expect(fake.prompts[0]?.prompt).toEqual([{ type: 'text', text: '修复 add' }])
    expect(result).toEqual({
      stopReason: 'end_turn',
      reply: '先看看代码。\n\n改好了。',
      toolCalls: [{ id: 't1', title: 'math.js', kind: 'edit', status: 'completed', locations: [`${CWD}/math.js`], diffs: [`${CWD}/math.js`], output: 'Edit applied successfully.' }],
      written: [],
      rejected: [],
    })
    expect(turn.events.map((event) => event.type)).toEqual(['message', 'message', 'tool', 'tool', 'plan', 'message'])
    expect(turn.events[3]).toMatchObject({ type: 'tool', call: { status: 'completed' } })
    expect(acp.busy).toBe(false)
  })

  it('许可请求交给处理函数，按决定选择编程工具提供的选项', async () => {
    const outcomes: RequestPermissionResponse[] = []
    const { acp } = await connect(async ({ permission }) => {
      outcomes.push(await permission('npm test'))
      outcomes.push(await permission('rm -rf build'))
      outcomes.push(await permission('git push'))
      return 'end_turn'
    })
    const decisions: PermissionDecision[] = ['allow_always', 'reject']
    const turn = handlers({
      requestPermission: async (request) => {
        turn.permissions.push(request)
        const decision = decisions.shift()
        if (!decision) throw new Error('界面断开了')
        return decision
      },
    })
    const result = await (await acp.newSession(CWD)).prompt('任务', turn)

    expect(turn.permissions[0]).toEqual({ kind: 'execute', title: 'npm test', input: { command: 'npm test' }, locations: [], allowAlways: true })
    expect(outcomes).toEqual([
      { outcome: { outcome: 'selected', optionId: 'always' } },
      { outcome: { outcome: 'selected', optionId: 'reject' } },
      // 没能问到用户时按拒绝处理
      { outcome: { outcome: 'selected', optionId: 'reject' } },
    ])
    expect(result.rejected).toEqual(['rm -rf build', 'git push'])
  })

  it('写文件交给处理函数（相对路径按工作目录解析），失败时编程工具收到错误', async () => {
    const errors: string[] = []
    const { acp } = await connect(async ({ client, params }) => {
      await client.request('fs/write_text_file', { sessionId: params.sessionId, path: join(CWD, 'a.txt'), content: 'A' })
      await client.request('fs/write_text_file', { sessionId: params.sessionId, path: 'sub/b.txt', content: 'B' })
      await client.request('fs/write_text_file', { sessionId: params.sessionId, path: join(CWD, 'locked.txt'), content: 'C' }).catch((error: RequestError) => errors.push(error.message))
      const { content } = await client.request('fs/read_text_file', { sessionId: params.sessionId, path: 'a.txt', line: 2, limit: 3 })
      errors.push(`read:${content}`)
      return 'end_turn'
    })
    const writes: [string, string][] = []
    const reads: unknown[] = []
    const turn = handlers({
      writeTextFile: async (path, content) => {
        if (path.endsWith('locked.txt')) throw new Error('文件被其他程序占用')
        writes.push([path, content])
      },
      readTextFile: async (path, range) => {
        reads.push([path, range])
        return '内容'
      },
    })
    const result = await (await acp.newSession(CWD)).prompt('任务', turn)

    expect(writes).toEqual([[join(CWD, 'a.txt'), 'A'], [join(CWD, 'sub/b.txt'), 'B']])
    expect(result.written).toEqual([join(CWD, 'a.txt'), join(CWD, 'sub/b.txt')])
    expect(errors[0]).toContain('文件被其他程序占用')
    expect(reads).toEqual([[join(CWD, 'a.txt'), { line: 2, limit: 3 }]])
    expect(errors[1]).toBe('read:内容')
  })

  it('不认识的会话（子任务）的请求交给正在运行的那一轮', async () => {
    const outcomes: RequestPermissionResponse[] = []
    const { acp } = await connect(async ({ permission, update }) => {
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '子任务的文字' } }, 'child-1')
      outcomes.push(await permission('子任务的命令', 'execute', 'child-1'))
      return 'end_turn'
    })
    const turn = handlers()
    const result = await (await acp.newSession(CWD)).prompt('任务', turn)
    expect(turn.permissions.map((request) => request.title)).toEqual(['子任务的命令'])
    expect(outcomes[0]).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(result.reply).toBe('子任务的文字')
  })

  it('取消：发送 session/cancel，等待中的许可请求按取消回复', async () => {
    const outcomes: RequestPermissionResponse[] = []
    const { fake, acp } = await connect(async ({ permission, cancelled }) => {
      outcomes.push(await permission('npm test'))
      // 收到取消后结束这一轮
      if (!cancelled.aborted) await new Promise((resolve) => cancelled.addEventListener('abort', resolve, { once: true }))
      return 'cancelled'
    })
    const controller = new AbortController()
    const turn = handlers({
      requestPermission: async (request, signal) => {
        turn.permissions.push(request)
        controller.abort()
        return never(signal)
      },
    })
    const session = await acp.newSession(CWD)
    const result = await session.prompt('任务', turn, controller.signal)

    expect(result.stopReason).toBe('cancelled')
    expect(fake.cancels).toEqual([session.id])
    expect(outcomes).toEqual([{ outcome: { outcome: 'cancelled' } }])
    expect(acp.closed).toBe(false)
  })

  it('取消后编程工具迟迟不结束这一轮时结束进程', async () => {
    const { fake, acp } = await connect(async ({ cancelled }) => never(AbortSignal.any([cancelled, AbortSignal.timeout(60_000)])).catch(() => new Promise<never>(() => {})), { cancelTimeout: 50 })
    const controller = new AbortController()
    const session = await acp.newSession(CWD)
    const running = session.prompt('任务', handlers(), controller.signal)
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    controller.abort()
    expect((await running).stopReason).toBe('cancelled')
    expect(fake.transport.close).toHaveBeenCalled()
  })

  it('进程退出时这一轮失败，之后不能再用', async () => {
    const holder: { fake?: ReturnType<typeof createFakeAgent> } = {}
    const connected = await connect(async () => {
      holder.fake!.exit('OpenCode 退出了（退出码 1）：\npanic')
      return new Promise<never>(() => {})
    })
    holder.fake = connected.fake
    const session = await connected.acp.newSession(CWD)
    await expect(session.prompt('任务', handlers())).rejects.toThrow('OpenCode 退出了（退出码 1）')
    expect(connected.acp.closed).toBe(true)
    await expect(connected.acp.newSession(CWD)).rejects.toThrow('OpenCode 退出了')
  })

  it('同一时间只运行一轮；编程工具报错时这一轮失败', async () => {
    let release!: () => void
    const { acp } = await connect(async ({ params }) => {
      if (params.prompt[0]?.type === 'text' && params.prompt[0].text === '报错') throw new RequestError(-32603, 'Upstream request failed: Model is unavailable.')
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return 'end_turn'
    })
    const first = await acp.newSession(CWD)
    const second = await acp.newSession(CWD)
    const running = first.prompt('第一个', handlers())
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    await expect(second.prompt('第二个', handlers())).rejects.toThrow('正在运行另一个任务')
    release()
    expect((await running).stopReason).toBe('end_turn')
    await expect(second.prompt('报错', handlers())).rejects.toThrow('Model is unavailable')
  })
})

describe('codingService', () => {
  const dirs: string[] = []
  const services: CodingService[] = []

  afterEach(async () => {
    await Promise.all(services.splice(0).map((service) => service.close()))
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function project(): string {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-pet-coding-'))
    dirs.push(dir)
    return dir
  }

  const MODEL: ModelSpec = { providerId: 'p', providerName: 'P', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', modelId: 'm1' }

  function createService(script: PromptScript, options: { idleTimeout?: number } = {}) {
    const launches: CodingLaunch[] = []
    const fakes: ReturnType<typeof createFakeAgent>[] = []
    const service = new CodingService({
      clientInfo: CLIENT_INFO,
      launch: async (launch) => {
        launches.push(launch)
        const fake = createFakeAgent(script)
        fakes.push(fake)
        return fake.transport
      },
      ...options,
    })
    services.push(service)
    return { service, launches, fakes }
  }

  it('同一个工作目录与模型的任务共用进程，每个任务是一个会话；可以在会话中继续', async () => {
    const { service, launches, fakes } = createService(async ({ update, params }) => {
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `完成：${params.sessionId}` } })
      return 'end_turn'
    })
    const cwd = project()
    const first = await service.run({ cwd, task: '任务一', model: MODEL }, handlers())
    expect(first).toMatchObject({ cwd, agent: 'Fake 1.0', reply: '完成：s1', stopReason: 'end_turn' })

    const second = await service.run({ cwd, task: '任务二', model: MODEL }, handlers())
    expect(second.sessionId).not.toBe(first.sessionId)
    expect(launches).toEqual([{ cwd, model: MODEL }])

    const continued = await service.run({ cwd, task: '再改一下', model: MODEL, sessionId: first.sessionId }, handlers())
    expect(continued).toMatchObject({ sessionId: first.sessionId, reply: '完成：s1' })
    expect(fakes[0]!.prompts.map((prompt) => prompt.sessionId)).toEqual(['s1', 's2', 's1'])

    // 换了模型（注入的配置不同）、换了编程工具的路径都另开进程
    await service.run({ cwd, task: '任务三', model: { ...MODEL, modelId: 'm2' } }, handlers())
    await service.run({ cwd, task: '任务四', model: MODEL, command: 'D:\\Tools\\opencode.exe' }, handlers())
    expect(launches).toHaveLength(3)
    expect(launches[2]).toEqual({ cwd, model: MODEL, command: 'D:\\Tools\\opencode.exe' })
    expect(service.processCount).toBe(3)
  })

  it('进程正在运行任务时新任务另开进程，最多同时运行 MAX_PROCESSES 个', async () => {
    const releases: (() => void)[] = []
    const { service, launches } = createService(async () => {
      await new Promise<void>((resolve) => releases.push(resolve))
      return 'end_turn'
    })
    const cwd = project()
    const running = Array.from({ length: MAX_PROCESSES }, (_, index) => service.run({ cwd, task: `任务${index}`, model: null }, handlers()))
    await vi.waitFor(() => expect(releases).toHaveLength(MAX_PROCESSES))
    expect(launches).toHaveLength(MAX_PROCESSES)
    await expect(service.run({ cwd, task: '再来一个', model: null }, handlers())).rejects.toThrow('同时进行的编程任务太多了')

    // 每个进程中的会话 id 都是 s1，继续时按返回的 sessionId 找到对应的进程
    releases[1]!()
    const done = await running[1]!
    const continued = service.run({ cwd, task: '继续', model: null, sessionId: done.sessionId }, handlers())
    await vi.waitFor(() => expect(releases).toHaveLength(MAX_PROCESSES + 1))
    releases[MAX_PROCESSES]!()
    await expect(continued).resolves.toMatchObject({ sessionId: done.sessionId })
    releases[0]!()
    releases[2]!()
    await Promise.all(running)
  })

  it('找不到之前的任务、工作目录不存在、正在运行的任务都不能继续', async () => {
    let release!: () => void
    const { service } = createService(async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return 'end_turn'
    })
    const cwd = project()
    await expect(service.run({ cwd, task: '继续', model: null, sessionId: 'nope' }, handlers())).rejects.toThrow('找不到这个编程任务')
    await expect(service.run({ cwd: join(cwd, 'missing'), task: '任务', model: null }, handlers())).rejects.toThrow('工作目录不存在')

    // 已经取消的任务不会启动
    await expect(service.run({ cwd, task: '任务', model: null }, handlers(), AbortSignal.abort())).rejects.toThrow(/abort/i)

    const running = service.run({ cwd, task: '任务', model: null }, handlers())
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    // 正在运行的任务不能继续：sessionId 在任务完成后才返回，这里从登记的会话中找到它
    const sessionId = [...(service as unknown as { sessions: Map<string, unknown> }).sessions.keys()].at(-1)!
    await expect(service.run({ cwd, task: '继续', model: null, sessionId }, handlers())).rejects.toThrow('还在进行中')
    release()
    await running
  })

  it('进程空闲一段时间后结束，它的会话不能再继续', async () => {
    const { service, fakes } = createService(async () => 'end_turn', { idleTimeout: 30 })
    const cwd = project()
    const { sessionId } = await service.run({ cwd, task: '任务', model: null }, handlers())
    await vi.waitFor(() => expect(fakes[0]!.transport.close).toHaveBeenCalled())
    expect(service.processCount).toBe(0)
    await expect(service.run({ cwd, task: '继续', model: null, sessionId }, handlers())).rejects.toThrow('找不到这个编程任务')
  })

  it('进程退出后不再使用，新任务重新启动；启动失败时报告原因', async () => {
    const { service, launches, fakes } = createService(async () => 'end_turn')
    const cwd = project()
    await service.run({ cwd, task: '任务', model: null }, handlers())
    fakes[0]!.exit('OpenCode 退出了（退出码 1）')
    await vi.waitFor(() => expect(service.processCount).toBe(0))
    await service.run({ cwd, task: '任务', model: null }, handlers())
    expect(launches).toHaveLength(2)

    const failing = new CodingService({ clientInfo: CLIENT_INFO, launch: async () => {
      throw new Error('没有找到 OpenCode')
    } })
    services.push(failing)
    await expect(failing.run({ cwd, task: '任务', model: null }, handlers())).rejects.toThrow('没有找到 OpenCode')
    expect(failing.processCount).toBe(0)
  })

  it('close 结束所有进程，之后不再接受任务', async () => {
    const { service, fakes } = createService(async () => 'end_turn')
    await service.run({ cwd: project(), task: '任务', model: null }, handlers())
    await service.close()
    expect(fakes[0]!.transport.close).toHaveBeenCalled()
    await expect(service.run({ cwd: project(), task: '任务', model: null }, handlers())).rejects.toThrow('正在退出')
  })
})

describe('openCode', () => {
  const MODEL: ModelSpec = { providerId: 'p', providerName: '我的服务商', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', modelId: 'vendor/model-1' }

  it('注入桌宠的模型：只启用这一个服务商，标题也用它生成', () => {
    expect(openCodeConfig(MODEL)).toEqual({
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      share: 'disabled',
      provider: {
        desktoppet: {
          npm: '@ai-sdk/openai-compatible',
          name: '我的服务商',
          options: { baseURL: 'https://api.example.com/v1', apiKey: 'sk-test' },
          models: { 'vendor/model-1': { name: 'vendor/model-1', tool_call: true } },
        },
      },
      model: 'desktoppet/vendor/model-1',
      small_model: 'desktoppet/vendor/model-1',
      enabled_providers: ['desktoppet'],
    })
    expect((openCodeConfig({ ...MODEL, protocol: 'anthropic' }).provider as Record<string, { npm: string }>).desktoppet!.npm).toBe('@ai-sdk/anthropic')
    expect(() => openCodeConfig({ ...MODEL, protocol: 'dashscope' })).toThrow('OpenCode 不能使用「我的服务商」的模型')
    // 不指定模型时使用 OpenCode 自己的配置
    expect(openCodeConfig(null)).toEqual({ $schema: 'https://opencode.ai/config.json', autoupdate: false, share: 'disabled' })
  })

  it('环境变量：注入配置与许可，不加载项目配置与外部技能', () => {
    const env = openCodeEnv(MODEL, { PATH: '/bin', HTTPS_PROXY: 'http://127.0.0.1:7897' })
    expect(env).toMatchObject({
      PATH: '/bin',
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
      OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    })
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual(openCodeConfig(MODEL))
    const permission = JSON.parse(env.OPENCODE_PERMISSION!) as Record<string, string>
    expect(permission).toEqual(OPENCODE_PERMISSION)
    for (const tool of ['edit', 'bash', 'webfetch', 'external_directory']) expect(permission[tool]).toBe('ask')
  })

  it.runIf(process.platform === 'win32')('查找 OpenCode：npm 全局安装的 .cmd 包装改为直接运行原生程序', () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-pet-opencode-'))
    try {
      writeFileSync(join(dir, 'opencode.cmd'), '@echo off\r\n')
      expect(findOpenCode({ PATH: dir, PATHEXT: '.EXE;.CMD' })?.toLowerCase()).toBe(join(dir, 'opencode.cmd').toLowerCase())
      const bin = join(dir, 'node_modules', 'opencode-ai', 'bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'opencode.exe'), '')
      expect(findOpenCode({ PATH: dir, PATHEXT: '.EXE;.CMD' })).toBe(join(bin, 'opencode.exe'))
      expect(findOpenCode({ PATH: join(dir, 'empty') })).toBeNull()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('设置中的路径：直接使用，找不到时返回 null', () => {
    expect(resolveOpenCode(process.execPath)?.toLowerCase()).toBe(process.execPath.toLowerCase())
    expect(resolveOpenCode(join(tmpdir(), 'desktop-pet-no-such-opencode'))).toBeNull()
  })

  it('检查 OpenCode：运行 --version 得到版本；找不到时说明原因', async () => {
    // 用 node 代替 OpenCode：node --version 输出 v24.x.y
    expect(await detectOpenCode(process.execPath)).toEqual({ found: true, path: process.execPath, version: process.versions.node })
    expect(await detectOpenCode('desktop-pet-no-such-opencode')).toEqual({ found: false, error: '找不到「desktop-pet-no-such-opencode」，请检查路径' })

    // 能找到但运行失败
    const dir = mkdtempSync(join(tmpdir(), 'desktop-pet-opencode-'))
    try {
      const script = join(dir, process.platform === 'win32' ? 'broken.cmd' : 'broken')
      writeFileSync(script, process.platform === 'win32' ? '@echo boom 1>&2\r\n@exit /b 3\r\n' : '#!/bin/sh\necho boom >&2\nexit 3\n', { mode: 0o755 })
      const status = await detectOpenCode(script)
      expect(status).toMatchObject({ found: true, error: '无法运行：boom' })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('查找 OpenCode：按 PATH 查找', () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-pet-opencode-'))
    try {
      writeFileSync(join(dir, 'opencode'), '')
      expect(findOpenCode({ PATH: dir })).toBe(join(dir, 'opencode'))
      expect(findOpenCode({ PATH: join(dir, 'empty') })).toBeNull()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
