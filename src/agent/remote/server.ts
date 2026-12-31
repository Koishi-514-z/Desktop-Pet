import type { LanguageModel } from 'ai'
import type { BirpcReturn } from 'birpc'
import type { LocalHost } from '@/agent/remote/host'
import type { AgentClientFunctions, AgentServerFunctions, CodingAgentStatus, HostState, RunRequest, TextChannel, WireAgentResult } from '@/agent/remote/protocol'
import type { RunHandle, RunPeer } from '@/agent/remote/runs'
import type { AgentRunOptions, PermissionReply, PermissionRequest, Skill, UserQuestion } from '@/agent/types'
import type { NamedFolder } from '@/files/types'
import type { McpServers, McpServerStatus } from '@/mcp/config'
import type { ModelSpec } from '@/utils/language-models'
import { createBirpc } from 'birpc'
import { runAgent, runProactiveAgent } from '@/agent'
import { createRemoteHost } from '@/agent/remote/host'
import { AgentRuns } from '@/agent/remote/runs'
import {
  CALLBACK_MARKER,
  CLIENT_EVENTS,
  decodeMessage,
  encodeMessage,
  PROTOCOL_VERSION,
  SIGNAL_MARKER,
  toWireEvent,
  toWireResult,
} from '@/agent/remote/protocol'
import { proactiveSkills } from '@/proactive/skills'
import { usageSourceOf } from '@/utils/language-models'

/** Agent 进程中的 MCP 服务器（见 sidecar/mcp/hub.ts）：所有连接共用，每个连接上的服务器作为一个技能 */
export interface McpService {
  configure: (servers: McpServers) => McpServerStatus[]
  reconnect: (name: string) => void
  /** 用户授权的文件夹 */
  setRoots: (roots: readonly NamedFolder[]) => void
  /** 已连接的服务器对应的技能 */
  skills: () => Skill[]
  /** 状态有变化时调用；返回值用来取消 */
  onStatus: (listener: (statuses: McpServerStatus[]) => void) => () => void
}

export interface AgentServerOptions {
  /** 所有的技能；每次运行只使用界面启用的 */
  skills: readonly Skill[]
  /** 创建模型，onUsage 报告每次调用的用量 */
  createModel: (spec: ModelSpec, onUsage: (usage: unknown) => void) => LanguageModel
  /** MCP 服务器；没有提供时界面发来的 MCP 配置不起作用 */
  mcp?: McpService
  /**
   * 所有连接共用的运行：界面断开后运行继续，重新连接后可以接回（见 runs.ts）。
   * 没有提供时运行属于这个连接，断开时打断
   */
  runs?: AgentRuns
  /** 在 Agent 进程中直接实现的宿主能力（如网页搜索），其余的转发给界面 */
  localHost?: (state: HostState) => LocalHost
  /**
   * 依赖这次运行的技能（如编程技能要用这次运行的模型配置），与 skills 一起按界面启用的过滤；
   * id 与 skills 中的相同时代替它（界面中的同名技能只有说明，见 Skill.sidecarOnly）
   */
  runSkills?: (request: RunRequest) => Skill[]
  /** 检查编程工具（见 sidecar/coding/opencode.ts）；没有提供时报告不可用 */
  codingStatus?: (command?: string) => Promise<CodingAgentStatus>
}

export interface AgentServerConnection {
  rpc: BirpcReturn<AgentClientFunctions, AgentServerFunctions>
  /** 连接断开时调用：这个连接上的运行等界面重新连接接回（没有共用的运行时打断） */
  close: () => void
}

let nextConnectionId = 0

/** 不需要结果的调用：连接已经断开时忽略 */
function fire(promise: Promise<unknown>) {
  promise.catch(() => {})
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
}

/**
 * Agent 进程中的一个连接：界面通过它运行 Agent，Agent 通过它回调界面（见 protocol.ts）。
 * 每次运行用界面发来的模型、技能与宿主的状态，运行中用到的宿主能力都转发给界面
 */
export function serveAgent(channel: TextChannel, options: AgentServerOptions): AgentServerConnection {
  const runs = options.runs ?? new AgentRuns({ orphanTimeout: 0 })
  /** 进行中的宿主调用的回调 */
  const hostCalls = new Map<string, Record<string, (...args: unknown[]) => void>>()
  let nextCallId = 0
  /** 界面的标识（见 hello）：没有提供时每个连接不同 */
  let clientId = `connection-${++nextConnectionId}`
  let closed = false

  const functions: AgentServerFunctions = {
    hello: (id) => {
      if (id) clientId = id
      return { protocol: PROTOCOL_VERSION }
    },
    runAgent: (request) => runs.start(request, clientId, peer, (handle) => run(request, handle)),
    attachRun: (runId, afterSeq) => runs.attach(runId, afterSeq, peer),
    listRuns: () => runs.list(clientId),
    cancel: (runId) => runs.cancel(runId),
    steer: (runId, input) => runs.steer(runId, input),
    hostCallback: (callId, key, args) => hostCalls.get(callId)?.[key]?.(...args),
    configureMcp: (servers) => options.mcp?.configure(servers) ?? [],
    reconnectMcp: (name) => options.mcp?.reconnect(name),
    setMcpRoots: (roots) => options.mcp?.setRoots(roots),
    codingStatus: async (command) => options.codingStatus?.(command) ?? { found: false, error: '这个 Agent 进程不支持编程技能' },
  }

  const rpc = createBirpc<AgentClientFunctions, AgentServerFunctions>(functions, {
    post: (data: string) => channel.post(data),
    on: (handler) => channel.on(handler),
    off: (handler) => channel.off?.(handler),
    serialize: encodeMessage,
    deserialize: (data: string) => decodeMessage(data),
    eventNames: [...CLIENT_EVENTS],
    // 授权、提问要等用户，运行可能很久：不设超时，连接断开时由 close 结束
    timeout: -1,
  })

  // MCP 服务器的状态转给界面
  const stopStatus = options.mcp?.onStatus((statuses) => fire(rpc.mcpStatus(statuses)))

  /** 调用宿主的异步方法：参数中的回调与 AbortSignal 换成标记 */
  function callHost(namespace: string, method: string, args: unknown[]): Promise<unknown> {
    const callId = String(++nextCallId)
    const callbacks: Record<string, (...args: unknown[]) => void> = {}
    const signals: AbortSignal[] = []
    const marshal = (value: unknown, key: string): unknown => {
      if (typeof value === 'function') {
        callbacks[key] = value as (...args: unknown[]) => void
        return { [CALLBACK_MARKER]: key }
      }
      if (value instanceof AbortSignal) {
        signals.push(value)
        return { [SIGNAL_MARKER]: 1 }
      }
      return value
    }
    const wireArgs = args.map((arg, index) => isPlainObject(arg)
      ? Object.fromEntries(Object.entries(arg).map(([key, value]) => [key, marshal(value, `${index}.${key}`)]))
      : marshal(arg, String(index)))

    const aborted = signals.find((signal) => signal.aborted)
    if (aborted) return Promise.reject(aborted.reason)
    hostCalls.set(callId, callbacks)
    const onAbort = () => fire(rpc.abortHost(callId))
    for (const signal of signals) signal.addEventListener('abort', onAbort, { once: true })
    return rpc.host(callId, namespace, method, wireArgs).finally(() => {
      hostCalls.delete(callId)
      for (const signal of signals) signal.removeEventListener('abort', onAbort)
    })
  }

  /** 运行通过它回调界面 */
  const peer: RunPeer = {
    get closed() {
      return closed
    },
    callHost,
    hostEvent: (namespace, method, args) => fire(rpc.hostEvent(namespace, method, args)),
    skillHost: (runId, name, args) => rpc.skillHost(runId, name, args),
    skillHostEvent: (runId, seq, name, args) => fire(rpc.skillHostEvent(runId, seq, name, args)),
    background: (runId) => rpc.background(runId),
    event: (runId, seq, event) => fire(rpc.event(runId, seq, event)),
    usage: (source, usage) => fire(rpc.usage(source, usage)),
  }

  /** 运行 Agent：回调界面都经过 handle（界面断开时等它接回，见 runs.ts） */
  async function run(request: RunRequest, handle: RunHandle): Promise<WireAgentResult | null> {
    const host = createRemoteHost(request.host, {
      call: handle.callHost,
      notify: handle.hostEvent,
    }, options.localHost?.(request.host))
    const model = (spec: ModelSpec) => options.createModel(spec, (usage) => handle.usage(usageSourceOf(spec), usage))
    // 内置的技能（依赖这次运行的技能代替同名的），加上 MCP 服务器（运行开始时已连接的）
    const perRun = options.runSkills?.(request) ?? []
    const replaced = new Set(perRun.map((skill) => skill.id))
    const available = [...options.skills.filter((skill) => !replaced.has(skill.id)), ...perRun, ...(options.mcp?.skills() ?? [])]
    const enabled = available.filter((skill) => request.skills.includes(skill.id))
    const callbacks = new Set(request.callbacks)

    // 背景信息（如相关的记忆）可能还在准备：现在就开始要，执行模块需要时再等待它
    let background: Promise<string> | undefined
    if (request.background) {
      background = handle.background()
      // 没有用上（如直接调用工具）时不报未处理的错误
      background.catch(() => {})
    }

    const { models } = request
    const agentOptions: AgentRunOptions = {
      model: model(models.executor),
      ...(models.router ? { routerModel: model(models.router) } : {}),
      ...(models.vision ? { visionModel: model(models.vision) } : {}),
      ...(models.audio ? { audioModel: model(models.audio) } : {}),
      host,
      messages: request.messages,
      skills: request.mode === 'proactive' ? proactiveSkills(enabled) : enabled,
      ...(request.directCall ? { directCall: request.directCall } : {}),
      ...(request.requestedSkills ? { requestedSkills: request.requestedSkills } : {}),
      ...(background ? { background } : {}),
      abortSignal: handle.signal,
      ...(request.userInput ? { userInput: handle.inbox } : {}),
      onEvent: (event) => handle.event(toWireEvent(event)),
      ...(callbacks.has('requestPermission')
        ? { requestPermission: (permission: PermissionRequest) => handle.skillHost('requestPermission', [permission]) as Promise<boolean | PermissionReply> }
        : {}),
      ...(callbacks.has('askUser')
        ? { askUser: (question: UserQuestion) => handle.skillHost('askUser', [question]) as Promise<string | null> }
        : {}),
      ...(callbacks.has('attachImages') ? { attachImages: (images) => handle.skillHostEvent('attachImages', [images]) } : {}),
      ...(callbacks.has('attachAudios') ? { attachAudios: (audios) => handle.skillHostEvent('attachAudios', [audios]) } : {}),
      ...(callbacks.has('setStatus') ? { setStatus: (status) => handle.skillHostEvent('setStatus', [status]) } : {}),
    }
    const result = request.mode === 'proactive' ? await runProactiveAgent(agentOptions) : await runAgent(agentOptions)
    return result && toWireResult(result)
  }

  return {
    rpc,
    close: () => {
      if (closed) return
      // 先标记为断开：进行中的调用因为连接关闭而失败时，运行据此知道要等界面接回
      closed = true
      stopStatus?.()
      runs.detach(peer)
      rpc.$close(new Error('与界面的连接断开了'))
    },
  }
}
