import type { AgentHost } from '@/agent/host'
import type { AgentClientFunctions, AgentServerFunctions, TextChannel } from '@/agent/remote/protocol'
import type { AgentResult } from '@/agent/types'
import type { AgentTask } from '@/host/runner'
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

/** 在 Agent 进程中运行 Agent：界面一侧的连接 */
export interface RemoteAgent {
  run: (task: AgentTask) => Promise<AgentResult | null>
  readonly closed: boolean
  /** 关闭连接：还在进行的运行以 error 结束 */
  close: (error?: Error) => void
}

export interface RemoteAgentOptions {
  /** 提供给 Agent 进程使用的宿主 */
  host: AgentHost
  /** 模型调用的用量 */
  onUsage?: (source: ModelUsageSource, usage: unknown) => void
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
  const runs = new Map<string, AgentTask>()
  /** 进行中的宿主调用：Agent 进程那边的 AbortSignal 触发时中止 */
  const hostCalls = new Map<string, AbortController>()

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
      const fn = runs.get(runId)?.[name] as ((...args: unknown[]) => unknown) | undefined
      if (!fn) throw new Error(`这次运行没有提供 ${name}`)
      return fn(...args)
    },
    skillHostEvent: (runId, name, args) => {
      const fn = runs.get(runId)?.[name] as ((...args: unknown[]) => void) | undefined
      fn?.(...args)
    },
    background: async (runId) => (await runs.get(runId)?.background) ?? '',
    event: (runId, event) => {
      const task = runs.get(runId)
      task?.onEvent?.(fromWireEvent(event, task.skills))
    },
    usage: (source, usage) => options.onUsage?.(source, usage),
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

  const { protocol } = await withTimeout(rpc.hello(), options.helloTimeout ?? 5000, 'Agent 进程没有响应')
  if (protocol !== PROTOCOL_VERSION) {
    rpc.$close()
    throw new Error(`Agent 进程的协议版本（${protocol}）与界面（${PROTOCOL_VERSION}）不同，需要重新构建 Agent 进程`)
  }

  async function run(task: AgentTask): Promise<AgentResult | null> {
    task.abortSignal?.throwIfAborted()
    const runId = crypto.randomUUID()
    runs.set(runId, task)
    const onAbort = () => fire(rpc.cancel(runId))
    task.abortSignal?.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await rpc.runAgent({
        runId,
        mode: task.mode ?? 'chat',
        models: task.models,
        skills: task.skills.map((skill) => skill.id),
        messages: task.messages,
        ...(task.directCall ? { directCall: task.directCall } : {}),
        ...(task.requestedSkills ? { requestedSkills: task.requestedSkills } : {}),
        background: task.background !== undefined,
        callbacks: SKILL_HOST_NAMES.filter((name) => task[name] !== undefined),
        host: readHostState(host),
      })
      return result && fromWireResult(result, task.skills)
    }
    finally {
      task.abortSignal?.removeEventListener('abort', onAbort)
      runs.delete(runId)
    }
  }

  return {
    run,
    get closed() {
      return rpc.$closed
    },
    close: (error) => rpc.$close(error),
  }
}
