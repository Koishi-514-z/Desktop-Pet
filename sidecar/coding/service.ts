import type { AcpClientOptions, AcpSession, AcpTransport, CodingTurnHandlers, CodingTurnResult } from './acp'
import type { ProcessExit } from '../process'
import type { ModelSpec } from '@/utils/language-models'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { ndJsonStream } from '@agentclientprotocol/sdk'
import { isNotFound, startProcess } from '../process'
import { AcpClient } from './acp'
import { openCodeArgs, openCodeEnv, resolveOpenCode } from './opencode'

/**
 * 编程任务：由编程工具（OpenCode）在指定的工作目录中完成。
 *
 * - 同一个工作目录、同一个模型的任务共用一个编程工具进程；进程正在运行任务时，新任务另开一个进程（最多 MAX_PROCESSES 个）
 * - 每个任务是编程工具中的一个会话，返回 sessionId，之后可以在同一个会话中继续（编程工具记得之前做了什么）
 * - 进程空闲一段时间后结束，它的会话随之不能再继续
 */

export interface CodingLaunch {
  /** 工作目录（完整路径） */
  cwd: string
  /** 使用的模型；null 表示使用编程工具自己配置的模型 */
  model: ModelSpec | null
  /** 编程工具的路径（设置中的）；省略时按 PATH 查找 */
  command?: string
}

/** 启动编程工具，返回 ACP 连接 */
export type LaunchCodingAgent = (launch: CodingLaunch) => Promise<AcpTransport>

export interface CodingServiceOptions {
  clientInfo: { name: string, version: string }
  /** 启动编程工具，默认启动 OpenCode */
  launch?: LaunchCodingAgent
  /** 进程空闲多久后结束 */
  idleTimeout?: number
  acp?: Pick<AcpClientOptions, 'timeout' | 'cancelTimeout'>
}

export interface CodingTaskRequest {
  /** 工作目录（完整路径）：新任务必须提供；继续之前的任务时使用那个任务的工作目录 */
  cwd: string
  /** 交给编程工具的任务 */
  task: string
  model: ModelSpec | null
  /** 编程工具的路径（设置中的）；省略时按 PATH 查找 */
  command?: string
  /** 继续之前的任务：之前返回的 sessionId */
  sessionId?: string
}

export interface CodingTaskResult extends CodingTurnResult {
  /** 用于继续这个任务（不是编程工具中的会话 id：不同进程中的会话 id 可能相同） */
  sessionId: string
  cwd: string
  /** 编程工具的名称与版本，如 OpenCode 1.19.6 */
  agent: string
}

/** 同时运行的编程工具进程上限 */
export const MAX_PROCESSES = 3
const DEFAULT_IDLE_TIMEOUT = 15 * 60_000
/** 进程退出时附上的错误输出行数 */
const STDERR_LINES = 8

interface Entry {
  key: string
  client: Promise<AcpClient>
  /** 正在运行的任务数（同一个进程同一时间只运行一个） */
  active: number
  idleTimer?: ReturnType<typeof setTimeout>
}

interface SessionEntry {
  id: string
  entry: Entry
  session: AcpSession
}

function keyOf(launch: CodingLaunch): string {
  const cwd = process.platform === 'win32' ? launch.cwd.toLowerCase() : launch.cwd
  return JSON.stringify([cwd, launch.model, launch.command ?? null])
}

function describeExit(name: string, command: string, info: ProcessExit, stderr: string[]): string {
  if (isNotFound(info.error)) return `找不到 ${name}（${command}）`
  const status = info.code !== null ? `退出码 ${info.code}` : info.signal ? `信号 ${info.signal}` : '原因不明'
  const log = stderr.slice(-STDERR_LINES).join('\n')
  return `${name} 退出了（${status}）${log ? `：\n${log}` : ''}`
}

/** 启动 OpenCode（继承 Agent 进程的环境变量，再加上 extraEnv，如系统代理） */
export function openCodeLauncher(extraEnv: () => Record<string, string> = () => ({})): LaunchCodingAgent {
  return async ({ cwd, model, command: configured }) => {
    const command = resolveOpenCode(configured)
    if (!command) {
      throw new Error(configured
        ? `找不到设置中的 OpenCode「${configured}」，请检查路径`
        : '没有找到 OpenCode：请先安装（npm install -g opencode-ai），并确认可以在命令行中运行 opencode')
    }
    // 编程工具运行的命令（构建、测试）需要用户完整的环境变量（如 JAVA_HOME），不像 MCP 服务器那样只继承少数几个
    const base: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) base[key] = value
    }
    const stderr: string[] = []
    const child = await startProcess({
      command,
      args: openCodeArgs(cwd),
      cwd,
      env: openCodeEnv(model, { ...base, ...extraEnv() }),
      onStderr: (line) => {
        stderr.push(line)
        if (stderr.length > STDERR_LINES * 4) stderr.splice(0, stderr.length - STDERR_LINES)
      },
    })
    return {
      stream: ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>),
      close: async () => {
        await child.close()
      },
      exited: child.exited.then((info) => describeExit('OpenCode', command, info, stderr)),
    }
  }
}

export class CodingService {
  private readonly entries = new Set<Entry>()
  private readonly sessions = new Map<string, SessionEntry>()
  private readonly launch: LaunchCodingAgent
  private readonly idleTimeout: number
  private closing = false

  constructor(private readonly options: CodingServiceOptions) {
    this.launch = options.launch ?? openCodeLauncher()
    this.idleTimeout = options.idleTimeout ?? DEFAULT_IDLE_TIMEOUT
  }

  /** 运行一个编程任务（新任务，或在 sessionId 的会话中继续） */
  async run(request: CodingTaskRequest, handlers: CodingTurnHandlers, signal?: AbortSignal): Promise<CodingTaskResult> {
    if (this.closing) throw new Error('Agent 进程正在退出')
    signal?.throwIfAborted()
    // 登记后进程就算在运行（active 已经加一），不会被当成空闲的进程结束或交给别的任务
    const { id, entry, session } = request.sessionId ? this.existing(request.sessionId) : await this.start(request, signal)
    try {
      const client = await entry.client
      const result = await session.prompt(request.task, handlers, signal)
      const info = client.info?.agentInfo
      return { ...result, sessionId: id, cwd: session.cwd, agent: info ? `${info.title ?? info.name} ${info.version}`.trim() : '编程工具' }
    }
    finally {
      this.release(entry)
    }
  }

  private acquire(entry: Entry) {
    entry.active++
    clearTimeout(entry.idleTimer)
  }

  private release(entry: Entry) {
    entry.active--
    this.scheduleIdle(entry)
  }

  /** 之前的任务的工作目录；找不到（没有这个任务或进程已经结束）时为 null */
  cwdOf(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.session.cwd ?? null
  }

  /** 之前的任务（会话） */
  private existing(sessionId: string): SessionEntry {
    const found = this.sessions.get(sessionId)
    if (!found) throw new Error('找不到这个编程任务（编程工具空闲后会结束，之前的任务不能再继续），请重新开始一个任务')
    if (found.entry.active > 0) throw new Error('这个编程任务还在进行中')
    this.acquire(found.entry)
    return found
  }

  /** 新任务：找一个空闲的进程（没有就启动一个），在其中创建会话 */
  private async start(request: CodingTaskRequest, signal?: AbortSignal): Promise<SessionEntry> {
    const cwd = resolve(request.cwd)
    let isDirectory = false
    try {
      isDirectory = statSync(cwd).isDirectory()
    }
    catch {}
    if (!isDirectory) throw new Error(`工作目录不存在：${cwd}`)

    const launch: CodingLaunch = { cwd, model: request.model, ...(request.command ? { command: request.command } : {}) }
    const key = keyOf(launch)
    let entry = [...this.entries].find((item) => item.key === key && item.active === 0)
    if (!entry) {
      if (this.entries.size >= MAX_PROCESSES) this.closeIdleEntry()
      if (this.entries.size >= MAX_PROCESSES) throw new Error(`同时进行的编程任务太多了（最多 ${MAX_PROCESSES} 个），请等其他任务完成`)
      entry = this.spawn(key, launch)
    }
    this.acquire(entry)
    try {
      signal?.throwIfAborted()
      const client = await entry.client
      signal?.throwIfAborted()
      const session = await client.newSession(cwd)
      const found = { id: randomUUID(), entry, session }
      this.sessions.set(found.id, found)
      return found
    }
    catch (error) {
      this.release(entry)
      throw error
    }
  }

  private spawn(key: string, launch: CodingLaunch): Entry {
    const client = (async () => AcpClient.connect(await this.launch(launch), { clientInfo: this.options.clientInfo, ...this.options.acp }))()
    const entry: Entry = { key, client, active: 0 }
    this.entries.add(entry)
    // 没能启动、进程退出（包括崩溃）后不再使用
    void client.then((acp) => acp.done, () => {}).then(() => this.drop(entry))
    return entry
  }

  private scheduleIdle(entry: Entry) {
    clearTimeout(entry.idleTimer)
    if (entry.active > 0 || !this.entries.has(entry)) return
    entry.idleTimer = setTimeout(() => void this.closeEntry(entry), this.idleTimeout)
    entry.idleTimer.unref()
  }

  /** 进程数到上限时，结束一个空闲的进程给新任务让位 */
  private closeIdleEntry() {
    const idle = [...this.entries].find((item) => item.active === 0)
    if (idle) void this.closeEntry(idle)
  }

  /** 不再使用这个进程：忘掉它和它的会话 */
  private drop(entry: Entry) {
    clearTimeout(entry.idleTimer)
    this.entries.delete(entry)
    for (const [id, found] of this.sessions) {
      if (found.entry === entry) this.sessions.delete(id)
    }
  }

  private async closeEntry(entry: Entry) {
    this.drop(entry)
    const client = await entry.client.catch(() => null)
    await client?.close()
  }

  /** 正在运行的进程数（用于测试与状态显示） */
  get processCount(): number {
    return this.entries.size
  }

  /** 结束所有编程工具进程（Agent 进程退出前） */
  async close(): Promise<void> {
    this.closing = true
    await Promise.all([...this.entries].map((entry) => this.closeEntry(entry)))
  }
}
