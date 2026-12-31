import type { AgentHost } from '@/agent/host'
import type { AgentClientFunctions, AgentServerFunctions, CodingAgentStatus, DetachedRun, HostSettings, TextChannel, WireAgentResult } from '@/agent/remote/protocol'
import type { AgentResult } from '@/agent/types'
import type { AgentTask } from '@/host/runner'
import type { NamedFolder } from '@/files/types'
import type { McpServers, McpServerStatus } from '@/mcp/config'
import type { ModelUsageSource } from '@/utils/language-models'
import { createBirpc } from 'birpc'
import {
  CALLBACK_MARKER,
  decodeMessage,
  encodeMessage,
  fromWireEvent,
  fromWireResult,
  HOST_NAMESPACES,
  PROTOCOL_VERSION,
  readHostState,
  SERVER_EVENTS,
  SIGNAL_MARKER,
  SKILL_HOST_NAMES,
} from '@/agent/remote/protocol'

/**
 * 运行进行中连接断开了：运行还在 Agent 进程中继续，重新连接后用 attach 接回
 * （lastSeq 是收到的最后一条事件的序号）
 */
export class RunDetachedError extends Error {
  constructor(readonly runId: string, readonly lastSeq: number, cause: unknown) {
    super(cause instanceof Error ? cause.message : '与 Agent 进程的连接断开了', { cause })
    this.name = 'RunDetachedError'
  }
}

/** 在 Agent 进程中运行 Agent：界面一侧的连接 */
export interface RemoteAgent {
  /** 运行 Agent；tag 是界面自己用的标记，界面刷新后据此接回运行（见 listRuns）。连接断开时以 RunDetachedError 结束 */
  run: (task: AgentTask, options?: { tag?: string }) => Promise<AgentResult | null>
  /** 接回连接断开前开始的运行：收到 afterSeq 之后的事件与运行的结果 */
  attach: (runId: string, task: AgentTask, afterSeq?: number) => Promise<AgentResult | null>
  /** 这个界面（clientId）断开连接后还没有接回的运行，如界面刷新前开始的 */
  listRuns: () => Promise<DetachedRun[]>
  /** 打断一次运行（如界面刷新后不再需要的） */
  cancel: (runId: string) => void
  /** 把 MCP 服务器的配置发给 Agent 进程，返回当前的状态（连接在后台进行，之后的变化由 onMcpStatus 报告） */
  configureMcp: (servers: McpServers) => Promise<McpServerStatus[]>
  reconnectMcp: (name: string) => void
  /** 告诉 Agent 进程用户授权的文件夹（转告本机运行的 MCP 服务器） */
  setMcpRoots: (roots: NamedFolder[]) => void
  /** MCP 服务器的状态有变化时调用；返回值用来取消 */
  onMcpStatus: (listener: (statuses: McpServerStatus[]) => void) => () => void
  /** 检查编程工具（OpenCode）：command 为设置中的路径，省略时按 PATH 查找 */
  codingStatus: (command?: string) => Promise<CodingAgentStatus>
  readonly closed: boolean
  /** 关闭连接：还在进行的运行以 error 结束 */
  close: (error?: Error) => void
}

export interface RemoteAgentOptions {
  /** 提供给 Agent 进程使用的宿主 */
  host: AgentHost
  /** 模型调用的用量 */
  onUsage?: (source: ModelUsageSource, usage: unknown) => void
  /** 界面的标识，界面刷新后不变（如窗口的名称）：用来找回刷新前开始的运行 */
  clientId?: string
  /** 每次运行开始时交给 Agent 进程的设置（如搜索服务，Agent 进程直接调用） */
  settings?: () => HostSettings
  /** 等待 Agent 进程确认协议版本的时间 */
  helloTimeout?: number
}

/** 不需要结果的调用：连接已经断开时忽略 */
function fire(promise: Promise<unknown>) {
  promise.catch(() => {})
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
}

/** 宿主调用的参数中的标记（见 protocol.ts 的 CALLBACK_MARKER） */
function markerOf(value: unknown, marker: string): unknown {
  return isPlainObject(value) && Object.keys(value).length === 1 && marker in value ? value[marker] : undefined
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * 连接 Agent 进程：确认协议版本后返回，之后用 run 在 Agent 进程中运行 Agent。
 * Agent 进程运行中用到的宿主能力、授权与提问、进度都由这里转给界面（见 protocol.ts）
 */
export async function connectRemoteAgent(channel: TextChannel, options: RemoteAgentOptions): Promise<RemoteAgent> {
  const { host } = options
  /** 进行中的运行；lastSeq：收到的最后一条事件的序号 */
  const runs = new Map<string, { task: AgentTask, lastSeq: number }>()
  /** 进行中的宿主调用：Agent 进程那边的 AbortSignal 触发时中止 */
  const hostCalls = new Map<string, AbortController>()
  const mcpListeners = new Set<(statuses: McpServerStatus[]) => void>()

  /** 宿主的方法：只接受宿主的命名空间中的方法，不接受 Object 自带的属性（如 constructor） */
  function hostMethod(namespace: string, method: string): (...args: unknown[]) => unknown {
    if (!(HOST_NAMESPACES as readonly string[]).includes(namespace) || method in Object.prototype) {
      throw new Error(`宿主没有 ${namespace}.${method}`)
    }
    const target = host[namespace as keyof AgentHost] as unknown as Record<string, unknown>
    const fn = target[method]
    if (typeof fn !== 'function') throw new Error(`宿主没有 ${namespace}.${method}`)
    return (...args) => (fn as (...args: unknown[]) => unknown).apply(target, args)
  }

  const functions: AgentClientFunctions = {
    host: async (callId, namespace, method, args) => {
      const fn = hostMethod(namespace, method)
      const controller = new AbortController()
      const unmarshal = (value: unknown): unknown => {
        if (markerOf(value, SIGNAL_MARKER) !== undefined) return controller.signal
        const key = markerOf(value, CALLBACK_MARKER)
        if (typeof key === 'string') return (...callbackArgs: unknown[]) => fire(rpc.hostCallback(callId, key, callbackArgs))
        return value
      }
      const realArgs = args.map((arg) => isPlainObject(arg) && markerOf(arg, SIGNAL_MARKER) === undefined && markerOf(arg, CALLBACK_MARKER) === undefined
        ? Object.fromEntries(Object.entries(arg).map(([key, value]) => [key, unmarshal(value)]))
        : unmarshal(arg))
      hostCalls.set(callId, controller)
      try {
        return await fn(...realArgs)
      }
      finally {
        hostCalls.delete(callId)
      }
    },
    hostEvent: (namespace, method, args) => {
      const warn = (error: unknown) => console.warn(`[agent] 宿主的 ${namespace}.${method} 出错：`, error)
      try {
        const result = hostMethod(namespace, method)(...args)
        if (result instanceof Promise) result.catch(warn)
      }
      catch (error) {
        warn(error)
      }
    },
    abortHost: (callId) => hostCalls.get(callId)?.abort(),
    skillHost: async (runId, name, args) => {
      const fn = runs.get(runId)?.task[name] as ((...args: unknown[]) => unknown) | undefined
      if (!fn) throw new Error(`这次运行没有提供 ${name}`)
      return fn(...args)
    },
    skillHostEvent: (runId, seq, name, args) => {
      const entry = runs.get(runId)
      if (!entry || seq <= entry.lastSeq) return
      entry.lastSeq = seq
      const fn = entry.task[name] as ((...args: unknown[]) => void) | undefined
      fn?.(...args)
    },
    background: async (runId) => (await runs.get(runId)?.task.background) ?? '',
    event: (runId, seq, event) => {
      const entry = runs.get(runId)
      if (!entry || seq <= entry.lastSeq) return
      entry.lastSeq = seq
      entry.task.onEvent?.(fromWireEvent(event, entry.task.skills))
    },
    usage: (source, usage) => options.onUsage?.(source, usage),
    mcpStatus: (statuses) => {
      for (const listener of mcpListeners) listener(statuses)
    },
  }

  const rpc = createBirpc<AgentServerFunctions, AgentClientFunctions>(functions, {
    post: (data: string) => channel.post(data),
    on: (handler) => channel.on(handler),
    off: (handler) => channel.off?.(handler),
    serialize: encodeMessage,
    deserialize: (data: string) => decodeMessage(data),
    eventNames: [...SERVER_EVENTS],
    // 运行可能很久（等待授权、深度研究）：不设超时，连接断开时由 close 结束
    timeout: -1,
  })

  const { protocol } = await withTimeout(rpc.hello(options.clientId), options.helloTimeout ?? 5000, 'Agent 进程没有响应')
  if (protocol !== PROTOCOL_VERSION) {
    rpc.$close()
    throw new Error(`Agent 进程的协议版本（${protocol}）与界面（${PROTOCOL_VERSION}）不同，需要重新构建 Agent 进程`)
  }

  /** 跟着一次运行：转发事件与回调，直到得到结果；连接断开时以 RunDetachedError 结束 */
  async function follow(runId: string, task: AgentTask, lastSeq: number, request: () => Promise<WireAgentResult | null>): Promise<AgentResult | null> {
    task.abortSignal?.throwIfAborted()
    const entry = { task, lastSeq }
    runs.set(runId, entry)
    const onAbort = () => fire(rpc.cancel(runId))
    task.abortSignal?.addEventListener('abort', onAbort, { once: true })
    let stopForwarding: (() => void) | undefined
    try {
      const pending = request()
      // 用户在执行中补充的消息转发给这次运行（在开始运行的请求之后发出，Agent 进程那边已经有这次运行了）
      stopForwarding = task.userInput?.forwardTo((input) => fire(rpc.steer(runId, input)))
      const result = await pending
      return result && fromWireResult(result, task.skills)
    }
    catch (error) {
      if (rpc.$closed && !task.abortSignal?.aborted) throw new RunDetachedError(runId, entry.lastSeq, error)
      throw error
    }
    finally {
      stopForwarding?.()
      task.abortSignal?.removeEventListener('abort', onAbort)
      if (runs.get(runId) === entry) runs.delete(runId)
    }
  }

  function run(task: AgentTask, runOptions: { tag?: string } = {}): Promise<AgentResult | null> {
    const runId = crypto.randomUUID()
    return follow(runId, task, 0, () => rpc.runAgent({
      runId,
      mode: task.mode ?? 'chat',
      models: task.models,
      skills: task.skills.map((skill) => skill.id),
      messages: task.messages,
      ...(task.directCall ? { directCall: task.directCall } : {}),
      ...(task.requestedSkills ? { requestedSkills: task.requestedSkills } : {}),
      background: task.background !== undefined,
      callbacks: SKILL_HOST_NAMES.filter((name) => task[name] !== undefined),
      ...(task.userInput ? { userInput: true } : {}),
      host: readHostState(host, options.settings?.()),
      ...(task.coding ? { coding: task.coding } : {}),
      ...(runOptions.tag !== undefined ? { tag: runOptions.tag } : {}),
    }))
  }

  return {
    run,
    attach: (runId, task, afterSeq = 0) => follow(runId, task, afterSeq, () => rpc.attachRun(runId, afterSeq)),
    listRuns: () => rpc.listRuns(),
    cancel: (runId) => fire(rpc.cancel(runId)),
    configureMcp: (servers) => rpc.configureMcp(servers),
    reconnectMcp: (name) => fire(rpc.reconnectMcp(name)),
    setMcpRoots: (roots) => fire(rpc.setMcpRoots(roots)),
    onMcpStatus: (listener) => {
      mcpListeners.add(listener)
      return () => mcpListeners.delete(listener)
    },
    codingStatus: (command) => rpc.codingStatus(command),
    get closed() {
      return rpc.$closed
    },
    close: (error) => rpc.$close(error),
  }
}
