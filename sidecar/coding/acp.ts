import type {
  ClientConnection,
  ContentBlock,
  InitializeResponse,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  StopReason,
  Stream,
  ToolCallContent,
  ToolCallStatus,
  ToolCallUpdate,
  ToolKind,
} from '@agentclientprotocol/sdk'
import { isAbsolute, resolve } from 'node:path'
import { client, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'

/**
 * ACP（Agent Client Protocol）客户端：驱动一个编程工具（如 OpenCode）进程。
 *
 * - 一个 AcpClient 对应一个进程，可以有多个会话（session），但同一时间只运行一轮（prompt turn）：
 *   编程工具的子任务（subagent）会用新的 sessionId 发来请求，这样可以把它们交给正在运行的那一轮
 * - 执行操作前的许可请求、写文件交给这一轮的处理函数（由技能接到界面上的许可卡片与授权文件夹）
 * - 不提供终端（terminal）：命令由编程工具自己运行，运行前必须请求许可（见 opencode.ts 中注入的配置）
 */

/** 工具调用（编程工具的一次读文件、改文件、运行命令等） */
export interface CodingToolCall {
  id: string
  title: string
  kind: ToolKind | null
  status: ToolCallStatus
  /** 涉及的文件或目录 */
  locations: string[]
  /** 改动预览（diff）中的文件 */
  diffs: string[]
  /** 输出的文字（截断） */
  output?: string
}

/** 一轮中的进展，用于显示状态 */
export type CodingEvent =
  | { type: 'tool', call: CodingToolCall }
  | { type: 'message', text: string }
  | { type: 'thought', text: string }
  | { type: 'plan', entries: { content: string, status: string }[] }

/** 编程工具执行操作前的许可请求 */
export interface CodingPermissionRequest {
  /** 工具类型：edit（改文件）、execute（运行命令）、read、other（如访问工作目录之外）等 */
  kind: ToolKind | null
  /** 编程工具给出的标题，如命令、文件名 */
  title: string
  /** 工具的参数（命令、diff 等），原样交给界面展示 */
  input: unknown
  /** 涉及的文件或目录 */
  locations: string[]
  /** 编程工具是否提供「始终允许」 */
  allowAlways: boolean
}

export type PermissionDecision = 'allow_once' | 'allow_always' | 'reject'

/** 一轮的处理函数：由调用方（技能）提供，接到界面与授权的文件夹上 */
export interface CodingTurnHandlers {
  /** 请求许可；signal 中止表示这一轮被取消，此时返回什么都会按取消处理 */
  requestPermission: (request: CodingPermissionRequest, signal: AbortSignal) => Promise<PermissionDecision>
  /** 写入文件（编程工具在得到许可后改动文件）：完整路径与完整内容 */
  writeTextFile: (path: string, content: string) => Promise<void>
  /** 读取文件：line 从 1 开始，limit 为行数 */
  readTextFile: (path: string, range: { line?: number, limit?: number }) => Promise<string>
  onEvent?: (event: CodingEvent) => void
}

export interface CodingTurnResult {
  stopReason: StopReason
  /** 编程工具的回复（这一轮中的所有文字） */
  reply: string
  toolCalls: CodingToolCall[]
  /** 通过客户端写入的文件 */
  written: string[]
  /** 被用户拒绝的操作（标题） */
  rejected: string[]
}

/** 与编程工具进程的连接 */
export interface AcpTransport {
  stream: Stream
  /** 结束进程 */
  close: () => Promise<void>
  /** 进程退出：说明原因（如退出码与最后几行错误输出） */
  exited: Promise<string>
}

export interface AcpClientOptions {
  clientInfo: { name: string, version: string }
  /** 等待 initialize、session/new 响应的时间 */
  timeout?: number
  /** 取消后等待这一轮结束的时间，超过后结束进程 */
  cancelTimeout?: number
}

const DEFAULT_TIMEOUT = 60_000
const DEFAULT_CANCEL_TIMEOUT = 10_000
/** 工具输出最多保留的字数 */
const MAX_OUTPUT = 2_000

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

function textOf(content: ToolCallContent[] | null | undefined): string | undefined {
  const texts = (content ?? []).flatMap((item) => item.type === 'content' && item.content.type === 'text' ? [item.content.text] : [])
  if (!texts.length) return undefined
  const text = texts.join('\n')
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}…` : text
}

/** 处理函数的错误交给编程工具：原因写在消息中（普通的错误只会变成「Internal error」） */
function toRequestError(error: unknown): RequestError {
  if (error instanceof RequestError) return error
  return new RequestError(-32603, error instanceof Error ? error.message : String(error))
}

function chunkText(content: ContentBlock): string {
  return content.type === 'text' ? content.text : ''
}

/** 按许可的决定选出编程工具提供的选项；没有对应的选项时返回 null（按取消处理） */
function pickOption(options: PermissionOption[], decision: PermissionDecision): PermissionOption | null {
  const order: PermissionOption['kind'][] = decision === 'allow_always'
    ? ['allow_always', 'allow_once']
    : decision === 'allow_once' ? ['allow_once'] : ['reject_once', 'reject_always']
  for (const kind of order) {
    const option = options.find((item) => item.kind === kind)
    if (option) return option
  }
  return null
}

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } }

/** 正在运行的一轮 */
class Turn {
  readonly controller = new AbortController()
  private readonly calls = new Map<string, CodingToolCall>()
  private readonly segments: string[] = ['']
  private readonly written = new Set<string>()
  private readonly rejected: string[] = []

  constructor(readonly session: AcpSession, private readonly handlers: CodingTurnHandlers) {}

  get signal(): AbortSignal {
    return this.controller.signal
  }

  private emit(event: CodingEvent) {
    try {
      this.handlers.onEvent?.(event)
    }
    catch (error) {
      console.warn('[coding] 处理进展时出错：', error)
    }
  }

  private mergeCall(update: ToolCallUpdate): CodingToolCall {
    const existing = this.calls.get(update.toolCallId)
    const call: CodingToolCall = existing ?? { id: update.toolCallId, title: '', kind: null, status: 'pending', locations: [], diffs: [] }
    if (update.title) call.title = update.title
    if (update.kind) call.kind = update.kind
    if (update.status) call.status = update.status
    if (update.locations) call.locations = update.locations.map((location) => location.path)
    if (update.content) {
      const diffs = update.content.flatMap((item) => item.type === 'diff' ? [item.path] : [])
      if (diffs.length) call.diffs = diffs
      const output = textOf(update.content)
      if (output !== undefined) call.output = output
    }
    this.calls.set(call.id, call)
    return call
  }

  handleUpdate(update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = chunkText(update.content)
        if (!text) return
        this.segments[this.segments.length - 1] += text
        this.emit({ type: 'message', text })
        return
      }
      case 'agent_thought_chunk': {
        const text = chunkText(update.content)
        if (text) this.emit({ type: 'thought', text })
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        // 工具调用之后的文字另起一段
        if (this.segments.at(-1)) this.segments.push('')
        this.emit({ type: 'tool', call: { ...this.mergeCall(update) } })
        return
      }
      case 'plan':
        this.emit({ type: 'plan', entries: update.entries.map((entry) => ({ content: entry.content, status: entry.status })) })
    }
  }

  async requestPermission(params: RequestPermissionRequest, requestSignal: AbortSignal): Promise<RequestPermissionResponse> {
    if (this.signal.aborted) return CANCELLED
    const call = this.mergeCall(params.toolCall)
    const request: CodingPermissionRequest = {
      kind: params.toolCall.kind ?? call.kind,
      title: params.toolCall.title ?? call.title,
      input: params.toolCall.rawInput,
      locations: params.toolCall.locations?.map((location) => location.path) ?? call.locations,
      allowAlways: params.options.some((option) => option.kind === 'allow_always'),
    }
    const signal = AbortSignal.any([this.signal, requestSignal])
    let decision: PermissionDecision
    try {
      decision = await Promise.race([
        this.handlers.requestPermission(request, signal),
        new Promise<never>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason)
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
      ])
    }
    catch (error) {
      if (signal.aborted) return CANCELLED
      // 没能问到用户时一律拒绝
      console.warn('[coding] 请求许可时出错，按拒绝处理：', error)
      decision = 'reject'
    }
    if (signal.aborted) return CANCELLED
    if (decision === 'reject') this.rejected.push(request.title)
    const option = pickOption(params.options, decision)
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : CANCELLED
  }

  async writeTextFile(path: string, content: string) {
    if (this.signal.aborted) throw new RequestError(-32603, '任务已经取消')
    const target = isAbsolute(path) ? path : resolve(this.session.cwd, path)
    try {
      await this.handlers.writeTextFile(target, content)
    }
    catch (error) {
      throw toRequestError(error)
    }
    this.written.add(target)
  }

  async readTextFile(path: string, range: { line?: number, limit?: number }): Promise<string> {
    if (this.signal.aborted) throw new RequestError(-32603, '任务已经取消')
    const target = isAbsolute(path) ? path : resolve(this.session.cwd, path)
    try {
      return await this.handlers.readTextFile(target, range)
    }
    catch (error) {
      throw toRequestError(error)
    }
  }

  result(stopReason: StopReason): CodingTurnResult {
    return {
      stopReason,
      reply: this.segments.map((segment) => segment.trim()).filter(Boolean).join('\n\n'),
      toolCalls: [...this.calls.values()].map((call) => ({ ...call })),
      written: [...this.written],
      rejected: [...this.rejected],
    }
  }
}

/** 编程工具中的一个会话：同一个会话中的多轮共享上下文（继续上一个任务） */
export class AcpSession {
  turn: Turn | null = null

  constructor(private readonly owner: AcpClient, readonly id: string, readonly cwd: string) {}

  /** 正在运行一轮 */
  get busy(): boolean {
    return this.owner.busy
  }

  /**
   * 运行一轮：发送任务，等编程工具完成。signal 中止时发送 session/cancel，
   * 编程工具迟迟不结束这一轮时结束进程
   */
  prompt(text: string, handlers: CodingTurnHandlers, signal?: AbortSignal): Promise<CodingTurnResult> {
    return this.owner.runTurn(this, text, handlers, signal)
  }
}

export class AcpClient {
  private readonly sessions = new Map<string, AcpSession>()
  private activeTurn: Turn | null = null
  private exitReason: string | null = null
  private readonly connection: ClientConnection
  private readonly timeout: number
  private readonly cancelTimeout: number
  /** initialize 的响应：编程工具的名称、版本与能力 */
  info: InitializeResponse | null = null

  private constructor(private readonly transport: AcpTransport, options: AcpClientOptions) {
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT
    this.cancelTimeout = options.cancelTimeout ?? DEFAULT_CANCEL_TIMEOUT
    const app = client({ name: options.clientInfo.name })
      .onRequest('session/request_permission', ({ params, signal }) => {
        const turn = this.turnFor(params.sessionId)
        return turn ? turn.requestPermission(params, signal) : CANCELLED
      })
      .onRequest('fs/write_text_file', async ({ params }) => {
        const turn = this.turnFor(params.sessionId)
        if (!turn) throw new RequestError(-32603, '没有正在运行的任务，不能写入文件')
        await turn.writeTextFile(params.path, params.content)
        return {}
      })
      .onRequest('fs/read_text_file', async ({ params }) => {
        const turn = this.turnFor(params.sessionId)
        if (!turn) throw new RequestError(-32603, '没有正在运行的任务，不能读取文件')
        const range = { ...(params.line == null ? {} : { line: params.line }), ...(params.limit == null ? {} : { limit: params.limit }) }
        return { content: await turn.readTextFile(params.path, range) }
      })
      .onRequest('*', ({ method }) => {
        throw RequestError.methodNotFound(method)
      })
      .onNotification('session/update', ({ params }) => {
        this.turnFor(params.sessionId)?.handleUpdate(params.update)
      })
    this.connection = app.connect(transport.stream)
    void transport.exited.then((reason) => {
      this.exitReason = reason
      this.connection.close(new Error(reason))
    })
  }

  /** 连接编程工具并完成初始化（声明可以读写文件，不提供终端） */
  static async connect(transport: AcpTransport, options: AcpClientOptions): Promise<AcpClient> {
    const acp = new AcpClient(transport, options)
    try {
      acp.info = await acp.call(acp.connection.agent.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
        clientInfo: options.clientInfo,
      }), '初始化')
    }
    catch (error) {
      await acp.close()
      throw error
    }
    return acp
  }

  /** 进程已经退出（或连接已经关闭） */
  get closed(): boolean {
    return this.exitReason !== null || this.connection.signal.aborted
  }

  get busy(): boolean {
    return this.activeTurn !== null
  }

  /** 连接关闭（进程退出或调用了 close）时完成 */
  get done(): Promise<void> {
    return this.connection.closed.catch(() => {})
  }

  /** 等待请求的响应：进程退出或超时都会失败 */
  private call<T>(request: Promise<T>, action: string, timeout = this.timeout): Promise<T> {
    return withTimeout(Promise.race([request, this.exitedError()]), timeout, `编程工具${action}超时（${Math.round(timeout / 1000)} 秒没有响应）`)
  }

  /** 进程退出时失败（只用于和请求竞争：先标记为已处理，请求先完成时不会成为未处理的错误） */
  private exitedError(): Promise<never> {
    const exited = this.transport.exited.then((reason) => {
      throw new Error(reason)
    })
    exited.catch(() => {})
    return exited
  }

  /** 请求来自的会话的那一轮：不认识的会话（编程工具的子任务）交给正在运行的那一轮 */
  private turnFor(sessionId: string): Turn | null {
    const session = this.sessions.get(sessionId)
    if (session) return session.turn
    return this.activeTurn
  }

  async newSession(cwd: string): Promise<AcpSession> {
    if (this.closed) throw new Error(this.exitReason ?? '编程工具已经退出')
    const response = await this.call(this.connection.agent.request('session/new', { cwd, mcpServers: [] }), '创建会话')
    const session = new AcpSession(this, response.sessionId, cwd)
    this.sessions.set(session.id, session)
    return session
  }

  /** @internal 由 AcpSession.prompt 调用 */
  async runTurn(session: AcpSession, text: string, handlers: CodingTurnHandlers, signal?: AbortSignal): Promise<CodingTurnResult> {
    if (this.closed) throw new Error(this.exitReason ?? '编程工具已经退出')
    if (this.activeTurn) throw new Error('编程工具正在运行另一个任务')
    signal?.throwIfAborted()

    const turn = new Turn(session, handlers)
    this.activeTurn = turn
    session.turn = turn
    let cancelled = false
    let cancelTimer: ReturnType<typeof setTimeout> | undefined
    let giveUp!: (reason: StopReason) => void
    // 取消后编程工具应该很快以 cancelled 结束这一轮；迟迟不结束就结束进程
    const cancelWait = new Promise<StopReason>((resolve) => {
      giveUp = resolve
    })
    const onAbort = () => {
      if (cancelled) return
      cancelled = true
      turn.controller.abort(signal?.reason)
      void this.connection.agent.notify('session/cancel', { sessionId: session.id }).catch(() => {})
      cancelTimer = setTimeout(() => {
        console.warn('[coding] 取消后编程工具没有结束任务，结束进程')
        void this.close()
        giveUp('cancelled')
      }, this.cancelTimeout)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const prompt = this.connection.agent.request('session/prompt', { sessionId: session.id, prompt: [{ type: 'text', text }] })
      let stopReason: StopReason
      try {
        stopReason = await Promise.race([prompt.then((response) => response.stopReason), this.exitedError(), cancelWait])
      }
      catch (error) {
        // 取消后的出错（如进程被结束）按取消处理
        if (!cancelled) throw error
        stopReason = 'cancelled'
      }
      return turn.result(cancelled ? 'cancelled' : stopReason)
    }
    finally {
      clearTimeout(cancelTimer)
      signal?.removeEventListener('abort', onAbort)
      // 这一轮结束后不再处理它的许可请求等（编程工具应该已经不会再发）
      if (!turn.signal.aborted) turn.controller.abort(new Error('任务已经结束'))
      session.turn = null
      this.activeTurn = null
    }
  }

  /** 结束连接与进程 */
  async close(): Promise<void> {
    this.activeTurn?.controller.abort(new Error('编程工具已经关闭'))
    this.connection.close()
    await this.transport.close()
  }
}
