// @vitest-environment node
import type { CallToolResult } from '@modelcontextprotocol/client'
import type { Tool, ToolExecutionOptions } from 'ai'
import type { ImagesHost } from '@/agent/host'
import type { PermissionRequest, Skill, SkillContext, UserQuestion } from '@/agent/types'
import type { McpServerConfig, McpServerStatus } from '@/mcp/config'
import type { ConnectServer } from '../mcp/transport'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { MockLanguageModelV3 } from 'ai/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createFakeHost } from '@/agent/__tests__/fake-host'
import { proactiveSkills } from '@/proactive/skills'
import { McpHub } from '../mcp/hub'
import { exposedToolName, slugOf, toToolOutput } from '../mcp/tools'
import { connectServer } from '../mcp/transport'

// Agent 进程中的 MCP：服务器用 SDK 的 McpServer 实现，大部分测试通过内存中的连接，
// 最后几个测试启动真实的子进程（stdio）

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
const FIXTURE = fileURLToPath(new URL('./fixtures/stdio-server.mjs', import.meta.url))

/** 服务器收到的调用与取消 */
interface ServerLog {
  calls: string[]
  cancelled: string[]
}

function createServer(log: ServerLog, options: { instructions?: string } = {}) {
  const server = new McpServer({ name: 'test-server', version: '1.2.3' }, options.instructions ? { instructions: options.instructions } : {})
  server.registerTool('echo', {
    title: '回声',
    description: '原样返回文字\n第二行是更详细的说明',
    inputSchema: z.object({ text: z.string() }),
    annotations: { readOnlyHint: true },
  }, async ({ text }) => {
    log.calls.push(`echo:${text}`)
    return { content: [{ type: 'text', text: `回声：${text}` }] }
  })
  server.registerTool('fail', { description: '总是出错', inputSchema: z.object({}) }, async () => {
    log.calls.push('fail')
    return { content: [{ type: 'text', text: '服务器那边出错了' }], isError: true }
  })
  server.registerTool('snapshot', { description: '截图', inputSchema: z.object({}) }, async () => {
    log.calls.push('snapshot')
    return { content: [{ type: 'text', text: '截好了' }, { type: 'image', data: PNG, mimeType: 'image/png' }] }
  })
  server.registerTool('wait', { description: '一直等到被取消', inputSchema: z.object({}) }, async (_args, ctx) => {
    log.calls.push('wait')
    return new Promise<CallToolResult>((_, reject) => {
      ctx.mcpReq.signal.addEventListener('abort', () => {
        log.cancelled.push('wait')
        reject(new Error('cancelled'))
      })
    })
  })
  return server
}

/** 用内存中的连接代替启动服务器：每次连接创建一个新的服务器；factory 返回 Error 时连接失败 */
function memoryConnect(factory: (config: McpServerConfig) => McpServer | Error) {
  const servers: McpServer[] = []
  const connect = vi.fn<ConnectServer>(async (config, options) => {
    const server = factory(config)
    if (server instanceof Error) throw server
    servers.push(server)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = options.createClient()
    await client.connect(clientTransport, { timeout: options.timeout })
    return { client, remote: config.url ? new URL(config.url).host : null, close: () => client.close() }
  })
  return { connect, servers }
}

const hubs: McpHub[] = []
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((hub) => hub.close()))
})

function createHub(connect: ConnectServer, timeout = 5_000, callTimeout?: number) {
  const hub = new McpHub({ connect, timeout, ...(callTimeout ? { callTimeout } : {}) })
  hubs.push(hub)
  return hub
}

function statusOf(hub: McpHub, name: string): McpServerStatus | undefined {
  return hub.statuses().find((status) => status.name === name)
}

async function waitForState(hub: McpHub, name: string, state: McpServerStatus['state']) {
  await vi.waitFor(() => expect(statusOf(hub, name)?.state).toBe(state), { timeout: 5_000 })
  return statusOf(hub, name)!
}

function skillOf(hub: McpHub, id: string): Skill {
  const skill = hub.skills().find((item) => item.id === id)
  if (!skill) throw new Error(`没有技能 ${id}`)
  return skill
}

function context(overrides: Partial<SkillContext> = {}): SkillContext {
  const model = new MockLanguageModelV3()
  return { model, visionModel: model, audioModel: model, host: createFakeHost(), ...overrides }
}

function execute(tool: Tool | undefined, input: unknown, skillContext: SkillContext, abortSignal?: AbortSignal): Promise<unknown> {
  if (!tool?.execute) throw new Error('没有这个工具')
  const options: ToolExecutionOptions = { toolCallId: 'call-1', messages: [], experimental_context: skillContext, ...(abortSignal ? { abortSignal } : {}) }
  return Promise.resolve(tool.execute(input, options) as unknown)
}

const allow = () => vi.fn<(request: PermissionRequest) => Promise<boolean>>(async () => true)

describe('mCP 服务器的连接与状态', () => {
  it('连接后报告服务器的信息，工具包装成一个技能', async () => {
    const log: ServerLog = { calls: [], cancelled: [] }
    const { connect } = memoryConnect(() => createServer(log, { instructions: '用来测试的服务器。\n\n更多说明……' }))
    const hub = createHub(connect)
    const reports: McpServerStatus[][] = []
    hub.onStatus((statuses) => reports.push(statuses))

    const initial = hub.configure({ 'Test Server': { command: 'test-server' } })
    expect(initial).toEqual([{ name: 'Test Server', state: 'connecting', tools: [] }])

    const status = await waitForState(hub, 'Test Server', 'ready')
    expect(status.server).toEqual({ name: 'test-server', version: '1.2.3' })
    expect(status.skill).toMatchObject({ id: 'mcp_test_server', name: 'Test Server' })
    expect(status.tools).toContainEqual({ name: 'test_server__echo', mcpName: 'echo', title: '回声', description: '原样返回文字\n第二行是更详细的说明', readOnly: true })
    expect(reports.at(-1)).toEqual(hub.statuses())

    const skill = skillOf(hub, 'mcp_test_server')
    expect(Object.keys(skill.tools).sort()).toEqual(['test_server__echo', 'test_server__fail', 'test_server__snapshot', 'test_server__wait'])
    // 技能目录中的说明：服务器说明的第一段与工具列表
    expect(skill.description).toBe('用来测试的服务器。（MCP 服务器，工具：回声、fail、snapshot、wait）')
    expect(skill.instructions).toContain('更多说明……')
  })

  it('配置中写了说明时用配置的；只改说明不重新连接', async () => {
    const { connect } = memoryConnect(() => createServer({ calls: [], cancelled: [] }))
    const hub = createHub(connect)
    hub.configure({ notes: { command: 'notes', description: '查询笔记' } })
    await waitForState(hub, 'notes', 'ready')
    expect(skillOf(hub, 'mcp_notes').description).toMatch(/^查询笔记（MCP 服务器/)

    hub.configure({ notes: { command: 'notes', description: '查询和整理笔记' } })
    expect(statusOf(hub, 'notes')?.state).toBe('ready')
    expect(skillOf(hub, 'mcp_notes').description).toMatch(/^查询和整理笔记（MCP 服务器/)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('改了连接的配置时重新连接；删除的服务器断开；停用的不连接', async () => {
    const { connect, servers } = memoryConnect(() => createServer({ calls: [], cancelled: [] }))
    const hub = createHub(connect)
    hub.configure({ a: { command: 'a' }, b: { command: 'b' } })
    await waitForState(hub, 'a', 'ready')
    await waitForState(hub, 'b', 'ready')
    expect(connect).toHaveBeenCalledTimes(2)

    // a 改了参数：重新连接；b 删除：断开
    hub.configure({ a: { command: 'a', args: ['--verbose'] }, c: { command: 'c', disabled: true } })
    expect(statusOf(hub, 'a')?.state).toBe('connecting')
    expect(statusOf(hub, 'c')).toEqual({ name: 'c', state: 'disabled', tools: [] })
    expect(statusOf(hub, 'b')).toBeUndefined()
    await waitForState(hub, 'a', 'ready')
    expect(connect).toHaveBeenCalledTimes(3)
    expect(connect.mock.calls[2]![0]).toEqual({ command: 'a', args: ['--verbose'] })
    await vi.waitFor(() => expect(servers[1]!.isConnected()).toBe(false))
    expect(hub.skills().map((skill) => skill.id)).toEqual(['mcp_a'])

    // 启用 c
    hub.configure({ a: { command: 'a', args: ['--verbose'] }, c: { command: 'c' } })
    await waitForState(hub, 'c', 'ready')
    expect(connect).toHaveBeenCalledTimes(4)
  })

  it('名称不同但前缀相同的服务器：技能 id 加上序号', async () => {
    const { connect } = memoryConnect(() => createServer({ calls: [], cancelled: [] }))
    const hub = createHub(connect)
    hub.configure({ 'My Server': { command: 'x' }, 'my-server': { command: 'y' } })
    await waitForState(hub, 'My Server', 'ready')
    await waitForState(hub, 'my-server', 'ready')
    expect(hub.skills().map((skill) => skill.id)).toEqual(['mcp_my_server', 'mcp_my_server_2'])
    const names = hub.skills().flatMap((skill) => Object.keys(skill.tools))
    expect(new Set(names).size).toBe(names.length)
  })

  it('连接失败时报告原因；找不到命令、需要登录时说明怎么办', async () => {
    const { connect } = memoryConnect((config) => config.command
      ? Object.assign(new Error('spawn uvx ENOENT'), { code: 'ENOENT' })
      : new Error('Streamable HTTP error: Error POSTing to endpoint (HTTP 401): Unauthorized'))
    const hub = createHub(connect)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    hub.configure({ missing: { command: 'uvx', args: ['some-server'] }, remote: { url: 'https://example.com/mcp' } })
    expect((await waitForState(hub, 'missing', 'failed')).error).toContain('找不到命令「uvx」')
    expect((await waitForState(hub, 'remote', 'failed')).error).toContain('服务器要求登录：请在 headers 中写上令牌')
    expect(hub.skills()).toEqual([])
  })

  it('没有工具的服务器（只提供提示词等）：算作已连接，但没有技能', async () => {
    const { connect } = memoryConnect(() => {
      const server = new McpServer({ name: 'prompts-only', version: '1.0.0' })
      server.registerPrompt('greet', { description: '打招呼' }, () => ({ messages: [{ role: 'user', content: { type: 'text', text: '你好' } }] }))
      return server
    })
    const hub = createHub(connect)
    hub.configure({ prompts: { command: 'prompts' } })
    const status = await waitForState(hub, 'prompts', 'ready')
    expect(status.tools).toEqual([])
    expect(status.skill).toBeUndefined()
    expect(hub.skills()).toEqual([])
  })

  it('服务器断开时报告，重新连接后恢复', async () => {
    const { connect, servers } = memoryConnect(() => createServer({ calls: [], cancelled: [] }))
    const hub = createHub(connect)
    hub.configure({ s: { command: 's' } })
    await waitForState(hub, 's', 'ready')

    await servers[0]!.close()
    const status = await waitForState(hub, 's', 'failed')
    expect(status.error).toContain('连接断开了')
    expect(status.tools).toEqual([])
    expect(hub.skills()).toEqual([])

    hub.reconnect('s')
    await waitForState(hub, 's', 'ready')
    expect(skillOf(hub, 'mcp_s').id).toBe('mcp_s')
  })

  it('服务器的工具列表有变化时更新技能', async () => {
    const { connect, servers } = memoryConnect(() => createServer({ calls: [], cancelled: [] }))
    const hub = createHub(connect)
    hub.configure({ s: { command: 's' } })
    await waitForState(hub, 's', 'ready')

    servers[0]!.registerTool('added', { description: '新加的工具', inputSchema: z.object({}) }, async () => ({ content: [{ type: 'text', text: 'ok' }] }))
    await vi.waitFor(() => expect(Object.keys(skillOf(hub, 'mcp_s').tools)).toContain('s__added'), { timeout: 5_000 })
    expect(statusOf(hub, 's')?.tools.map((tool) => tool.mcpName)).toContain('added')
  })
})

describe('调用 MCP 服务器的工具', () => {
  async function readyHub(config: McpServerConfig = { command: 'test' }) {
    const log: ServerLog = { calls: [], cancelled: [] }
    const { connect } = memoryConnect(() => createServer(log))
    const hub = createHub(connect)
    hub.configure({ 'Test Server': config })
    await waitForState(hub, 'Test Server', 'ready')
    return { hub, log, skill: skillOf(hub, 'mcp_test_server') }
  }

  it('调用前请用户确认：卡片上显示工具、参数与执行的位置，允许后调用服务器', async () => {
    const { skill, log } = await readyHub()
    const requestPermission = allow()
    const setStatus = vi.fn<(status: string) => void>()

    const output = await execute(skill.tools.test_server__echo, { text: '你好' }, context({ requestPermission, setStatus }))

    expect(output).toBe('回声：你好')
    expect(log.calls).toEqual(['echo:你好'])
    expect(requestPermission).toHaveBeenCalledWith({
      kind: 'mcp:Test Server:echo',
      title: '使用「Test Server」的工具「回声」',
      reason: '原样返回文字',
      target: '{\n  "text": "你好"\n}',
      targetLabel: '参数',
      targetFormat: 'code',
      notice: '由本机运行的 MCP 服务器执行，它可能会读写文件、访问网络',
    })
    expect(setStatus).toHaveBeenCalledWith('正在使用「Test Server」的 回声…')
  })

  it('用户拒绝、或者没有界面可以确认时，不调用服务器', async () => {
    const { skill, log } = await readyHub()
    const deny = vi.fn<(request: PermissionRequest) => Promise<boolean>>(async () => false)

    expect(await execute(skill.tools.test_server__echo, { text: '你好' }, context({ requestPermission: deny }))).toMatchObject({ allowed: false })
    expect(await execute(skill.tools.test_server__echo, { text: '你好' }, context())).toMatchObject({ allowed: false })
    expect(log.calls).toEqual([])
  })

  it('远程服务器：提示参数会发送到哪里', async () => {
    const { skill } = await readyHub({ url: 'https://mcp.example.com/mcp' })
    const requestPermission = allow()
    await execute(skill.tools.test_server__echo, { text: 'x' }, context({ requestPermission }))
    expect(requestPermission.mock.calls[0]![0].notice).toBe('参数会发送到 mcp.example.com')
  })

  it('服务器报告出错时，工具调用以这个错误结束', async () => {
    const { skill } = await readyHub()
    await expect(execute(skill.tools.test_server__fail, {}, context({ requestPermission: allow() }))).rejects.toThrow('服务器那边出错了')
  })

  it('返回的图片保存后附加到对话中，结果中给出图片 id', async () => {
    const { skill } = await readyHub()
    const add = vi.fn<ImagesHost['add']>(async () => ({ id: 'img-1', width: 1, height: 1 }))
    const attachImages = vi.fn<NonNullable<SkillContext['attachImages']>>()

    const output = await execute(skill.tools.test_server__snapshot, {}, context({ requestPermission: allow(), host: createFakeHost({ images: { add } }), attachImages }))

    expect(add).toHaveBeenCalledWith(`data:image/png;base64,${PNG}`)
    expect(attachImages).toHaveBeenCalledWith([{ id: 'img-1', width: 1, height: 1 }])
    expect(output).toMatchObject({ text: '截好了', images: ['img-1'] })
  })

  it('打断时取消服务器上进行中的调用', async () => {
    const { skill, log } = await readyHub()
    const controller = new AbortController()

    const running = execute(skill.tools.test_server__wait, {}, context({ requestPermission: allow() }), controller.signal)
    running.catch(() => {})
    await vi.waitFor(() => expect(log.calls).toContain('wait'))
    controller.abort()

    await expect(running).rejects.toThrow(/abort/i)
    await vi.waitFor(() => expect(log.cancelled).toEqual(['wait']))
  })
})

describe('工具的筛选与主动交互', () => {
  async function readyHub(config: McpServerConfig) {
    const log: ServerLog = { calls: [], cancelled: [] }
    const { connect } = memoryConnect(() => createServer(log))
    const hub = createHub(connect)
    hub.configure({ s: config })
    await waitForState(hub, 's', 'ready')
    return { hub, log, connect }
  }

  it('停用的工具不交给模型，技能说明中也不列出；改了筛选不重新连接，全部停用时没有技能', async () => {
    const { hub, connect } = await readyHub({ command: 's', disabledTools: ['fail', 'wait'] })
    const skill = skillOf(hub, 'mcp_s')
    expect(Object.keys(skill.tools)).toEqual(['s__echo', 's__snapshot'])
    expect(skill.description).toContain('工具：回声、snapshot）')
    expect(statusOf(hub, 's')?.tools.find((tool) => tool.mcpName === 'fail')).toMatchObject({ name: 's__fail', disabled: true })

    hub.configure({ s: { command: 's', disabledTools: ['echo', 'fail', 'snapshot', 'wait'] } })
    expect(statusOf(hub, 's')).toMatchObject({ state: 'ready', tools: expect.arrayContaining([expect.objectContaining({ disabled: true })]) })
    expect(statusOf(hub, 's')?.skill).toBeUndefined()
    expect(hub.skills()).toEqual([])

    hub.configure({ s: { command: 's' } })
    expect(Object.keys(skillOf(hub, 'mcp_s').tools)).toEqual(['s__echo', 's__fail', 's__snapshot', 's__wait'])
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('主动交互：只用选择了的只读工具，调用时不询问；其他工具没有人确认时不运行', async () => {
    const { hub, log } = await readyHub({ command: 's', proactiveTools: ['echo', 'fail'] })
    const skill = skillOf(hub, 'mcp_s')
    // fail 不是只读的，选择了也不算
    expect(skill.proactiveTools).toEqual(['s__echo'])
    expect(statusOf(hub, 's')?.tools.filter((tool) => tool.proactive).map((tool) => tool.mcpName)).toEqual(['echo'])
    expect(proactiveSkills([skill]).map((item) => Object.keys(item.tools))).toEqual([['s__echo']])

    // 主动交互时没有 requestPermission
    expect(await execute(skill.tools.s__echo, { text: '早' }, context())).toBe('回声：早')
    expect(await execute(skill.tools.s__snapshot, {}, context())).toMatchObject({ allowed: false })
    expect(log.calls).toEqual(['echo:早'])
  })
})

describe('授权的文件夹（Roots）', () => {
  it('告诉本机运行的服务器，有变化时通知；远程服务器与写了 roots: false 的不告诉', async () => {
    const servers = new Map<string, McpServer>()
    const { connect } = memoryConnect((config) => {
      const server = createServer({ calls: [], cancelled: [] })
      servers.set(config.command ?? config.url!, server)
      return server
    })
    const hub = createHub(connect)
    const folder = { name: '项目', path: process.cwd() }
    hub.setRoots([folder])
    hub.configure({ local: { command: 'local' }, remote: { url: 'https://example.com/mcp' }, off: { command: 'off', roots: false } })
    for (const name of ['local', 'remote', 'off']) await waitForState(hub, name, 'ready')

    const local = servers.get('local')!.server
    expect((await local.listRoots()).roots).toEqual([{ uri: pathToFileURL(folder.path).href, name: '项目' }])
    expect(servers.get('https://example.com/mcp')!.server.getClientCapabilities()?.roots).toBeUndefined()
    expect(servers.get('off')!.server.getClientCapabilities()?.roots).toBeUndefined()

    let changed = 0
    local.setNotificationHandler('notifications/roots/list_changed', () => {
      changed++
    })
    const docs = { name: '文档', path: fileURLToPath(new URL('.', import.meta.url)) }
    hub.setRoots([folder, docs])
    await vi.waitFor(() => expect(changed).toBe(1))
    expect((await local.listRoots()).roots.map((root) => root.name)).toEqual(['项目', '文档'])
    // 没有变化时不通知
    hub.setRoots([folder, docs])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(changed).toBe(1)
  })
})

describe('服务器中途提问（Elicitation）', () => {
  function askingServer() {
    const server = new McpServer({ name: 'asking', version: '1.0.0' })
    server.registerTool('deploy', { title: '部署', description: '部署到指定的分支', inputSchema: z.object({}) }, async () => {
      const result = await server.server.elicitInput({
        message: '要部署哪个分支？',
        requestedSchema: { type: 'object', properties: { branch: { type: 'string', title: '分支' } }, required: ['branch'] },
      })
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    })
    return server
  }

  async function readyHub(callTimeout?: number) {
    const { connect } = memoryConnect(() => askingServer())
    const hub = createHub(connect, 5_000, callTimeout)
    hub.configure({ ci: { command: 'ci' } })
    await waitForState(hub, 'ci', 'ready')
    return skillOf(hub, 'mcp_ci')
  }

  it('由发起调用的运行向用户提问，回答交给服务器', async () => {
    const skill = await readyHub()
    const askUser = vi.fn<(question: UserQuestion) => Promise<string | null>>(async () => 'release')
    const setStatus = vi.fn<(status: string) => void>()

    const output = await execute(skill.tools.ci__deploy, {}, context({ requestPermission: allow(), askUser, setStatus }))

    expect(JSON.parse(String(output))).toMatchObject({ action: 'accept', content: { branch: 'release' } })
    expect(askUser.mock.calls[0]![0].question).toContain('「ci」想问你：要部署哪个分支？')
    expect(setStatus).toHaveBeenCalledWith('「ci」在等你回答…')
  })

  it('等用户回答时不计入调用的超时；没有回答的调用到时停止', async () => {
    const skill = await readyHub(150)
    const askUser = vi.fn<(question: UserQuestion) => Promise<string | null>>(() => new Promise((resolve) => setTimeout(() => resolve('main'), 400)))
    const output = await execute(skill.tools.ci__deploy, {}, context({ requestPermission: allow(), askUser }))
    expect(JSON.parse(String(output))).toMatchObject({ action: 'accept', content: { branch: 'main' } })

    const log: ServerLog = { calls: [], cancelled: [] }
    const { connect } = memoryConnect(() => createServer(log))
    const hub = createHub(connect, 5_000, 150)
    hub.configure({ s: { command: 's' } })
    await waitForState(hub, 's', 'ready')
    await expect(execute(skillOf(hub, 'mcp_s').tools.s__wait, {}, context({ requestPermission: allow() }))).rejects.toThrow('工具运行太久没有完成')
    await vi.waitFor(() => expect(log.cancelled).toEqual(['wait']))
  })

  it('不能向用户提问时（如主动交互）拒绝', async () => {
    const skill = await readyHub()
    const output = await execute(skill.tools.ci__deploy, {}, context({ requestPermission: allow() }))
    expect(JSON.parse(String(output))).toMatchObject({ action: 'decline' })
  })
})

describe('名称与结果的转换', () => {
  it('技能 id 的前缀：只有小写字母、数字与下划线，以字母开头；没有可用的字符时用散列', () => {
    expect(slugOf('GitHub')).toBe('github')
    expect(slugOf('My Server (dev)')).toBe('my_server_dev')
    expect(slugOf('123abc')).toBe('s123abc')
    expect(slugOf('Café')).toBe('cafe')
    expect(slugOf('文件系统')).toMatch(/^s[a-z0-9]+$/)
    expect(slugOf('文件系统')).not.toBe(slugOf('浏览器'))
    expect(slugOf('a'.repeat(40))).toHaveLength(24)
  })

  it('工具名：服务器前缀加工具名，不超过 64 个字符，重名时加序号', () => {
    const taken = new Set<string>()
    expect(exposedToolName('github', 'create_issue', taken)).toBe('github__create_issue')
    expect(exposedToolName('github', 'create.issue', taken)).toBe('github__create_issue_2')
    expect(exposedToolName('fs', 'read file/文本', taken)).toBe('fs__read_file_')
    const long = exposedToolName('server', 'x'.repeat(100), taken)
    expect(long.length).toBeLessThanOrEqual(64)
    expect(long).toMatch(/^[\w-]+$/)
    expect(exposedToolName('server', `${'x'.repeat(100)}y`, taken)).not.toBe(long)
  })

  it('结果：只有文字时直接给文字，特别长时截断（出错信息较短时就截断）；资源与链接附上说明；结构化结果在没有文字时使用', async () => {
    const skillContext = context()
    expect(await toToolOutput({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }, skillContext)).toBe('a\n\nb')
    // 交给模型时还会统一截短（见 src/agent/outputs.ts），这里只截断特别长的结果
    expect(await toToolOutput({ content: [{ type: 'text', text: 'x'.repeat(30_000) }] }, skillContext)).toBe('x'.repeat(30_000))
    expect(String(await toToolOutput({ content: [{ type: 'text', text: 'x'.repeat(500_000) }] }, skillContext))).toContain('已截断')
    await expect(toToolOutput({ content: [{ type: 'text', text: 'x'.repeat(30_000) }], isError: true }, skillContext)).rejects.toThrow('已截断')
    expect(await toToolOutput({ content: [] }, skillContext)).toBe('（工具没有返回内容）')
    expect(await toToolOutput({ content: [], structuredContent: { count: 3 } }, skillContext)).toEqual({ data: { count: 3 } })
    expect(await toToolOutput({
      content: [
        { type: 'resource', resource: { uri: 'file:///a.txt', text: '文件内容' } },
        { type: 'resource', resource: { uri: 'file:///b.bin', blob: 'AAAA', mimeType: 'application/octet-stream' } },
        { type: 'resource_link', uri: 'https://example.com/doc', name: '文档' },
      ],
    }, skillContext)).toEqual({
      text: '【file:///a.txt】\n文件内容',
      notes: ['返回了文件 file:///b.bin（application/octet-stream），内容没有读取', '链接：文档 https://example.com/doc'],
    })
  })
})

describe('本机运行的服务器（真实的子进程）', () => {
  /** 进程是否还在运行 */
  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0)
      return true
    }
    catch {
      return false
    }
  }

  it('启动服务器：传递代理与配置中的环境变量（不传其他环境变量），错误输出逐行报告，断开时结束进程', async () => {
    const lines: string[] = []
    process.env.FIXTURE_SECRET = '不应该传给服务器'
    try {
      const link = await connectServer({ command: process.execPath, args: [FIXTURE], env: { FIXTURE_TOKEN: 'abc' } }, {
        createClient: () => new Client({ name: 'test', version: '1.0.0' }),
        timeout: 20_000,
        onLog: (line) => lines.push(line),
        env: () => ({ HTTPS_PROXY: 'http://127.0.0.1:9' }),
      })
      expect(link.remote).toBeNull()
      expect(link.client.getInstructions()).toContain('测试用的服务器')
      const result = await link.client.callTool({ name: 'whoami', arguments: {} })
      const info = JSON.parse((result.content as { text: string }[])[0]!.text) as { pid: number, proxy: string, token: string, secret: string | null }
      expect(info).toMatchObject({ proxy: 'http://127.0.0.1:9', token: 'abc', secret: null })
      expect(lines).toContain('fixture server started')
      expect(alive(info.pid)).toBe(true)

      await link.close()
      await vi.waitFor(() => expect(alive(info.pid)).toBe(false), { timeout: 5_000 })
    }
    finally {
      delete process.env.FIXTURE_SECRET
    }
  }, 30_000)

  it('标准输入关闭后不退出的服务器：断开时强制结束', async () => {
    const link = await connectServer({ command: process.execPath, args: [FIXTURE, '--ignore-stdin-close'] }, {
      createClient: () => new Client({ name: 'test', version: '1.0.0' }),
      timeout: 20_000,
      onLog: () => {},
      env: () => ({}),
    })
    const result = await link.client.callTool({ name: 'whoami', arguments: {} })
    const { pid } = JSON.parse((result.content as { text: string }[])[0]!.text) as { pid: number }

    await link.close()
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 8_000 })
  }, 30_000)

  it('通过 McpHub：连接、调用工具，关闭时结束服务器进程；找不到命令时报告', async () => {
    const hub = new McpHub({ timeout: 20_000 })
    hubs.push(hub)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    hub.configure({ fixture: { command: process.execPath, args: [FIXTURE] }, missing: { command: 'desktop-pet-no-such-command' } })

    await vi.waitFor(() => expect(statusOf(hub, 'fixture')?.state).toBe('ready'), { timeout: 20_000 })
    const output = await execute(skillOf(hub, 'mcp_fixture').tools.fixture__whoami, {}, context({ requestPermission: allow() }))
    const { pid } = JSON.parse(String(output)) as { pid: number }
    expect(alive(pid)).toBe(true)
    expect(skillOf(hub, 'mcp_fixture').description).toBe('测试用的服务器。（MCP 服务器，工具：进程信息、授权的文件夹、提问）')

    // Roots 与 Elicitation 经过真实的 stdio 连接
    const folder = { name: '测试 文件夹', path: fileURLToPath(new URL('.', import.meta.url)) }
    hub.setRoots([folder])
    const roots = await execute(skillOf(hub, 'mcp_fixture').tools.fixture__roots, {}, context({ requestPermission: allow() }))
    expect(JSON.parse(String(roots))).toEqual([{ uri: pathToFileURL(folder.path).href, name: '测试 文件夹' }])
    const askUser = vi.fn<(question: UserQuestion) => Promise<string | null>>(async () => '小明')
    const answer = await execute(skillOf(hub, 'mcp_fixture').tools.fixture__ask, {}, context({ requestPermission: allow(), askUser }))
    expect(JSON.parse(String(answer))).toMatchObject({ action: 'accept', content: { name: '小明' } })

    await vi.waitFor(() => expect(statusOf(hub, 'missing')?.state).toBe('failed'), { timeout: 20_000 })
    expect(statusOf(hub, 'missing')?.error).toContain('找不到命令「desktop-pet-no-such-command」')
    // 错误输出（Windows 上是 cmd.exe 按系统代码页输出的提示）解码后没有乱码
    expect(statusOf(hub, 'missing')?.error).not.toContain('\uFFFD')

    await hub.close()
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 })
  }, 40_000)
})
