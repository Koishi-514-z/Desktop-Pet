import type { CallToolResult, ClientCapabilities, ElicitResult, Tool as McpTool } from '@modelcontextprotocol/client'
import type { McpService } from '@/agent/remote/server'
import type { Skill, SkillContext } from '@/agent/types'
import type { NamedFolder } from '@/files/types'
import type { McpServerConfig, McpServers, McpServerState, McpServerStatus, McpToolInfo } from '@/mcp/config'
import type { ConnectServer, McpLink } from './transport'
import type { CallToolOptions, McpServerHandle } from './tools'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { errorMessage } from '@/agent/utils'
import { connectionKey, transportKind } from '@/mcp/config'
import { elicit } from './elicitation'
import { buildSkill, slugOf } from './tools'
import { connectServer } from './transport'

/**
 * Agent 进程中的 MCP 服务器：按界面发来的配置连接、断开服务器，把连接上的服务器包装成技能（见 tools.ts），
 * 状态有变化时报告给界面。服务器进程只由这里启动，界面刷新、重新连接时不会重复启动。
 *
 * 服务器可以反过来向这里要两样东西：
 * - Roots：用户授权的文件夹（只告诉本机运行的服务器，配置中 roots 为 false 时不告诉），授权变化时通知服务器
 * - Elicitation：调用工具的中途向用户提问，由发起这次调用的运行的提问卡片询问（见 elicitation.ts）
 */

export interface McpHubOptions {
  /** 告诉服务器的客户端名称与版本 */
  clientInfo?: { name: string, version: string }
  /** 连接服务器的方式（测试中换成内存中的连接） */
  connect?: ConnectServer
  /** 等待服务器响应的时间：第一次用 npx、uvx 启动时要先下载，比较慢 */
  timeout?: number
  /** 本机运行的服务器额外的环境变量（如代理） */
  env?: () => Record<string, string>
  /** 单次调用工具的超时（默认 5 分钟） */
  callTimeout?: number
}

/** 错误输出最多保留的行数（连接失败时附在原因后面） */
const MAX_LOG_LINES = 20
const DEFAULT_TIMEOUT = 90_000
/** 单次调用工具的超时：服务器报告进度时重新计时，等用户回答服务器的提问时不计时 */
const CALL_TIMEOUT = 5 * 60_000
/** 交给 SDK 的超时（由这里自己计时，SDK 的超时设成最大，相当于不限） */
const NO_TIMEOUT = 0x7FFF_FFFF

/** 进行中的一次工具调用：服务器中途提问时向这次调用所在的运行提问，等待回答时暂停计时 */
interface ActiveCall {
  context: SkillContext
  hold: <T>(task: () => Promise<T>) => Promise<T>
}

interface Entry {
  name: string
  config: McpServerConfig
  /** 连接相关的配置：变化时要重新连接（只改了说明时不用） */
  key: string
  slug: string
  state: McpServerState
  error?: string
  link?: McpLink
  /** 最近创建的客户端（还在连接时也可以通知它授权的文件夹变了） */
  client?: Client
  calls: ActiveCall[]
  server?: { name: string, version: string }
  instructions?: string
  tools: McpTool[]
  skill?: Skill
  toolInfos: McpToolInfo[]
  log: string[]
  /** 已经断开或被新的配置替换：之后完成的异步操作不再修改状态 */
  closed: boolean
}

/** 是否把授权的文件夹告诉服务器：只告诉本机运行的服务器（远程服务器用不上，也不必知道本机的路径） */
function sharesRoots(config: McpServerConfig): boolean {
  return transportKind(config) === 'stdio' && config.roots !== false
}

function remoteOf(config: McpServerConfig): string | null {
  if (transportKind(config) === 'stdio' || !config.url) return null
  try {
    return new URL(config.url).host
  }
  catch {
    return null
  }
}

/** 连接失败的原因：加上服务器的错误输出（如找不到包、缺少 API Key） */
function describeFailure(error: unknown, entry: Entry): string {
  const code = (error as { code?: unknown } | null)?.code
  let message = errorMessage(error)
  if (code === 'ENOENT') message = `找不到命令「${entry.config.command}」：请确认已经安装（如 npx 需要 Node.js，uvx 需要 uv），并且可以在命令行中直接运行`
  else if (/timed? ?out/i.test(message)) message = `服务器没有响应（${message}）`
  else if (/\b401\b|unauthorized/i.test(message)) message = `服务器要求登录：请在 headers 中写上令牌，如 "Authorization": "Bearer …"（${message}）`
  const log = entry.log.slice(-5).join('\n')
  return log ? `${message}\n${log}` : message
}

export class McpHub implements McpService {
  private entries = new Map<string, Entry>()
  private listeners = new Set<(statuses: McpServerStatus[]) => void>()
  private emitScheduled = false
  private roots: { uri: string, name: string }[] = []
  private readonly clientInfo: { name: string, version: string }
  private readonly connectServer: ConnectServer
  private readonly timeout: number
  private readonly env: () => Record<string, string>
  private readonly callTimeout: number

  constructor(options: McpHubOptions = {}) {
    this.clientInfo = options.clientInfo ?? { name: 'desktop-pet', version: '0.0.0' }
    this.connectServer = options.connect ?? connectServer
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT
    this.env = options.env ?? (() => ({}))
    this.callTimeout = options.callTimeout ?? CALL_TIMEOUT
  }

  /** 按配置连接、断开服务器，返回当前的状态；连接在后台进行，之后的变化由 onStatus 报告 */
  configure(servers: McpServers): McpServerStatus[] {
    // 连接相关的配置没有变化的服务器保持连接（技能 id 也不变）；其余的断开，按新的配置重新连接
    const kept = new Map<string, Entry>()
    for (const [name, config] of Object.entries(servers)) {
      const entry = this.entries.get(name)
      if (entry && entry.key === connectionKey(config)) kept.set(name, entry)
    }
    for (const [name, entry] of this.entries) {
      if (kept.get(name) !== entry) void this.disconnect(entry)
    }

    const slugs = new Set([...kept.values()].map((entry) => entry.slug))
    const next = new Map<string, Entry>()
    for (const [name, config] of Object.entries(servers)) {
      let entry = kept.get(name)
      if (entry) {
        // 只改了说明、工具的筛选：更新技能，不用重新连接
        if (JSON.stringify(entry.config) !== JSON.stringify(config)) {
          entry.config = config
          this.rebuildSkill(entry)
        }
      }
      else {
        entry = this.createEntry(name, config, connectionKey(config), slugs)
        slugs.add(entry.slug)
        if (!config.disabled) void this.connect(entry)
      }
      next.set(name, entry)
    }
    this.entries = next
    this.scheduleEmit()
    return this.statuses()
  }

  /** 用户授权的文件夹：有变化时通知告诉了的服务器（服务器会重新来要） */
  setRoots(folders: readonly NamedFolder[]): void {
    const roots = folders.flatMap((folder) => {
      try {
        return [{ uri: pathToFileURL(folder.path).href, name: folder.name }]
      }
      catch {
        return []
      }
    })
    if (JSON.stringify(roots) === JSON.stringify(this.roots)) return
    this.roots = roots
    for (const entry of this.entries.values()) {
      if (!entry.closed && sharesRoots(entry.config)) entry.client?.sendRootsListChanged().catch(() => {})
    }
  }

  /** 重新连接一个服务器（如服务器退出了，或者改了服务器那边的设置） */
  reconnect(name: string): void {
    const entry = this.entries.get(name)
    if (!entry || entry.config.disabled) return
    void this.disconnect(entry)
    const fresh = this.createEntry(name, entry.config, entry.key, new Set(), entry.slug)
    this.entries.set(name, fresh)
    void this.connect(fresh)
    this.scheduleEmit()
  }

  statuses(): McpServerStatus[] {
    return [...this.entries.values()].map((entry) => ({
      name: entry.name,
      state: entry.state,
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.server ? { server: entry.server } : {}),
      ...(entry.skill ? { skill: { id: entry.skill.id, name: entry.skill.name, description: entry.skill.description } } : {}),
      tools: entry.toolInfos,
    }))
  }

  /** 连接上的服务器对应的技能（没有工具的服务器没有技能） */
  skills(): Skill[] {
    return [...this.entries.values()].flatMap((entry) => (entry.state === 'ready' && entry.skill ? [entry.skill] : []))
  }

  onStatus(listener: (statuses: McpServerStatus[]) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 断开所有服务器（Agent 进程退出前） */
  async close(): Promise<void> {
    const entries = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(entries.map((entry) => this.disconnect(entry)))
  }

  private createEntry(name: string, config: McpServerConfig, key: string, taken: Set<string>, slug?: string): Entry {
    // 技能 id 在服务器之间唯一：重名（如只有大小写不同）时加上序号
    let unique = slug ?? slugOf(name)
    if (!slug) for (let index = 2; taken.has(unique); index++) unique = `${slugOf(name)}_${index}`
    return {
      name,
      config,
      key,
      slug: unique,
      state: config.disabled ? 'disabled' : 'connecting',
      calls: [],
      tools: [],
      toolInfos: [],
      log: [],
      closed: false,
    }
  }

  private async connect(entry: Entry): Promise<void> {
    let link: McpLink | undefined
    try {
      link = await this.connectServer(entry.config, {
        createClient: () => this.createClient(entry),
        timeout: this.timeout,
        onLog: (line) => {
          entry.log.push(line)
          if (entry.log.length > MAX_LOG_LINES) entry.log.shift()
        },
        env: this.env,
      })
      if (entry.closed) {
        await link.close()
        return
      }
      entry.link = link
      const { client } = link
      // 服务器退出或连接断开（不是这里断开的）
      client.onclose = () => {
        if (entry.closed || entry.link !== link) return
        entry.link = undefined
        entry.state = 'failed'
        entry.skill = undefined
        entry.toolInfos = []
        const log = entry.log.slice(-5).join('\n')
        entry.error = `与服务器的连接断开了，可以点「重新连接」${log ? `\n${log}` : ''}`
        this.scheduleEmit()
      }
      // 只提供资源、提示词的服务器没有工具：算作已连接，但没有可用的技能
      const { tools } = client.getServerCapabilities()?.tools ? await client.listTools(undefined, { timeout: this.timeout }) : { tools: [] }
      if (entry.closed) return
      const version = client.getServerVersion()
      if (version) entry.server = { name: version.name, version: version.version }
      const instructions = client.getInstructions()
      if (instructions) entry.instructions = instructions
      entry.tools = tools
      entry.state = 'ready'
      this.rebuildSkill(entry)
    }
    catch (error) {
      if (entry.closed) return
      entry.link = undefined
      entry.state = 'failed'
      entry.error = describeFailure(error, entry)
      console.warn(`[mcp] 无法连接 MCP 服务器「${entry.name}」：`, entry.error)
      void link?.close()
    }
    this.scheduleEmit()
  }

  private createClient(entry: Entry): Client {
    const capabilities: ClientCapabilities = { elicitation: { form: {} } }
    if (sharesRoots(entry.config)) capabilities.roots = { listChanged: true }
    const client = new Client(this.clientInfo, {
      capabilities,
      // 服务器的工具有变化时（如登录后多了工具）更新技能
      listChanged: {
        tools: {
          onChanged: (error, tools) => {
            if (entry.closed || error || !tools) return
            entry.tools = tools
            this.rebuildSkill(entry)
            this.scheduleEmit()
          },
        },
      },
    })
    client.setRequestHandler('elicitation/create', (request) => this.elicit(entry, request.params))
    if (capabilities.roots) client.setRequestHandler('roots/list', () => ({ roots: this.roots }))
    entry.client = client
    return client
  }

  /** 服务器中途提问：由最近一次还在进行、并且可以向用户提问的调用所在的运行询问；没有时拒绝 */
  private async elicit(entry: Entry, params: { mode?: string, message: string, requestedSchema?: unknown }): Promise<ElicitResult> {
    const call = entry.calls.findLast((item) => item.context.askUser)
    const ask = call?.context.askUser
    if (!call || !ask || entry.closed || params.mode === 'url' || !params.requestedSchema) return { action: 'decline' }
    call.context.setStatus?.(`「${entry.name}」在等你回答…`)
    const form = { message: params.message, requestedSchema: params.requestedSchema as { properties?: Record<string, unknown>, required?: string[] } }
    return call.hold(() => elicit(form, ask, { name: entry.name, remote: remoteOf(entry.config) }))
  }

  /** 调用工具：自己计时（报告进度时重新计时，等用户回答服务器的提问时暂停），可以被运行打断 */
  private async callTool(entry: Entry, link: McpLink, name: string, args: Record<string, unknown>, options: CallToolOptions): Promise<CallToolResult> {
    const controller = new AbortController()
    const abort = () => controller.abort(options.signal?.reason)
    if (options.signal?.aborted) abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    let held = 0
    const arm = () => {
      clearTimeout(timer)
      if (held === 0) timer = setTimeout(() => controller.abort(new Error(`工具运行太久没有完成（超过 ${Math.round(this.callTimeout / 6_000) / 10} 分钟），已经停止`)), this.callTimeout)
    }
    const call: ActiveCall = {
      context: options.context,
      hold: async (task) => {
        held++
        clearTimeout(timer)
        try {
          return await task()
        }
        finally {
          held--
          arm()
        }
      },
    }
    entry.calls.push(call)
    arm()
    try {
      return await link.client.callTool({ name, arguments: args }, {
        signal: controller.signal,
        timeout: NO_TIMEOUT,
        onprogress: (progress) => {
          arm()
          options.onProgress?.(progress)
        },
      })
    }
    finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      entry.calls.splice(entry.calls.indexOf(call), 1)
    }
  }

  private rebuildSkill(entry: Entry) {
    const link = entry.link
    if (!link) return
    const handle: McpServerHandle = {
      name: entry.name,
      config: entry.config,
      remote: link.remote,
      ...(entry.instructions ? { instructions: entry.instructions } : {}),
      callTool: (name, args, options) => this.callTool(entry, link, name, args, options),
    }
    const { skill, tools } = buildSkill(handle, entry.slug, entry.tools)
    entry.skill = skill ?? undefined
    entry.toolInfos = tools
  }

  private disconnect(entry: Entry): Promise<void> {
    entry.closed = true
    const link = entry.link
    entry.link = undefined
    return link ? link.close().catch(() => {}) : Promise.resolve()
  }

  /** 同一时刻的多处变化合并成一次报告 */
  private scheduleEmit() {
    if (this.emitScheduled) return
    this.emitScheduled = true
    queueMicrotask(() => {
      this.emitScheduled = false
      const statuses = this.statuses()
      for (const listener of this.listeners) listener(statuses)
    })
  }
}
