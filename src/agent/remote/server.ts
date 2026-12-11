import type { LanguageModel } from 'ai'
import type { BirpcReturn } from 'birpc'
import type { AgentClientFunctions, AgentServerFunctions, RunRequest, TextChannel, WireAgentResult } from '@/agent/remote/protocol'
import type { AgentRunOptions, PermissionRequest, Skill, UserQuestion } from '@/agent/types'
import type { ModelSpec } from '@/utils/language-models'
import { createBirpc } from 'birpc'
import { runAgent, runProactiveAgent } from '@/agent'
import { createRemoteHost } from '@/agent/remote/host'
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

export interface AgentServerOptions {
  /** 所有的技能；每次运行只使用界面启用的 */
  skills: readonly Skill[]
  /** 创建模型，onUsage 报告每次调用的用量 */
  createModel: (spec: ModelSpec, onUsage: (usage: unknown) => void) => LanguageModel
}

export interface AgentServerConnection {
  rpc: BirpcReturn<AgentClientFunctions, AgentServerFunctions>
  /** 连接断开时调用：打断这个连接上所有的运行 */
  close: () => void
}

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
  const runs = new Map<string, AbortController>()
  /** 进行中的宿主调用的回调 */
  const hostCalls = new Map<string, Record<string, (...args: unknown[]) => void>>()
  let nextCallId = 0

  const functions: AgentServerFunctions = {
    hello: () => ({ protocol: PROTOCOL_VERSION }),
    runAgent: (request) => run(request),
    cancel: (runId) => runs.get(runId)?.abort(),
    hostCallback: (callId, key, args) => hostCalls.get(callId)?.[key]?.(...args),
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

  async function run(request: RunRequest): Promise<WireAgentResult | null> {
    const { runId } = request
    if (runs.has(runId)) throw new Error(`运行 ${runId} 已经在进行中`)
    const controller = new AbortController()
    runs.set(runId, controller)
    try {
      const host = createRemoteHost(request.host, {
        call: callHost,
        notify: (namespace, method, args) => fire(rpc.hostEvent(namespace, method, args)),
      })
      const model = (spec: ModelSpec) => options.createModel(spec, (usage) => fire(rpc.usage(usageSourceOf(spec), usage)))
      const enabled = options.skills.filter((skill) => request.skills.includes(skill.id))
      const callbacks = new Set(request.callbacks)

      // 背景信息（如相关的记忆）可能还在准备：现在就开始要，执行模块需要时再等待它
      let background: Promise<string> | undefined
      if (request.background) {
        background = rpc.background(runId)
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
        abortSignal: controller.signal,
        onEvent: (event) => fire(rpc.event(runId, toWireEvent(event))),
        ...(callbacks.has('requestPermission')
          ? { requestPermission: (permission: PermissionRequest) => rpc.skillHost(runId, 'requestPermission', [permission]) as Promise<boolean> }
          : {}),
        ...(callbacks.has('askUser')
          ? { askUser: (question: UserQuestion) => rpc.skillHost(runId, 'askUser', [question]) as Promise<string | null> }
          : {}),
        ...(callbacks.has('attachImages') ? { attachImages: (images) => fire(rpc.skillHostEvent(runId, 'attachImages', [images])) } : {}),
        ...(callbacks.has('attachAudios') ? { attachAudios: (audios) => fire(rpc.skillHostEvent(runId, 'attachAudios', [audios])) } : {}),
        ...(callbacks.has('setStatus') ? { setStatus: (status) => fire(rpc.skillHostEvent(runId, 'setStatus', [status])) } : {}),
      }
      const result = request.mode === 'proactive' ? await runProactiveAgent(agentOptions) : await runAgent(agentOptions)
      return result && toWireResult(result)
    }
    finally {
      runs.delete(runId)
    }
  }

  return {
    rpc,
    close: () => {
      for (const controller of runs.values()) controller.abort(new Error('与界面的连接断开了'))
      rpc.$close()
    },
  }
}
