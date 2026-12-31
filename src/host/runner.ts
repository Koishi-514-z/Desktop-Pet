import type { ModelMessage } from 'ai'
import type { CodingSettings, RunModels } from '@/agent/remote/protocol'
import type { UserInbox } from '@/agent/inbox'
import type { AgentEvent, AgentResult, AgentRunOptions, DirectToolCall, Skill, UserHost } from '@/agent/types'
import { runAgent, runProactiveAgent } from '@/agent'
import type { RemoteAgent } from '@/host/remote'
import { agentHost } from '@/host'
import { RunDetachedError } from '@/host/remote'
import { nextSidecarConnection, sidecarAgent } from '@/host/sidecar'
import { languageModelOf } from '@/utils/llm'

/** 运行中与 Agent 进程断开了连接时，等多久重新连上 */
const RECONNECT_WAIT = 60_000

/**
 * 一次 Agent 运行（意图识别与工具执行，见 agent/index.ts 的 runAgent）。
 * 模型以 ModelSpec 传入、技能以技能对象传入，在 Agent 进程中运行时只把 id 与连接信息发过去
 */
export interface AgentTask extends UserHost {
  /** chat：用户的请求；proactive：主动交互前获取信息（技能只保留了读取信息的工具） */
  mode?: 'chat' | 'proactive'
  models: RunModels
  skills: Skill[]
  messages: ModelMessage[]
  directCall?: DirectToolCall
  requestedSkills?: string[]
  /** 编程技能的设置（只在 Agent 进程中使用） */
  coding?: CodingSettings
  /** 背景信息（如相关的记忆），可以是还在准备的 Promise */
  background?: string | Promise<string>
  /** 用户在执行中补充的消息（见 AgentRunOptions.userInput）：在 Agent 进程中运行时转发过去 */
  userInput?: UserInbox
  onEvent?: (event: AgentEvent) => void
  abortSignal?: AbortSignal
}

/**
 * 运行 Agent：桌面应用中在 Agent 进程（sidecar）中运行；没有连上 Agent 进程（如在浏览器中开发、
 * Agent 进程没有启动或版本不同）时在界面中运行，两种方式的结果相同。
 *
 * 在 Agent 进程中运行时，运行中断开了连接不会打断运行：重新连上后接着收事件与结果。
 * tag 是界面自己用的标记：界面刷新后据此找回刷新前开始的运行（见 resumeAgentTask）
 */
export async function runAgentTask(task: AgentTask, options: { tag?: string } = {}): Promise<AgentResult | null> {
  const remote = await sidecarAgent()
  return remote ? followRemote(remote, task, (agent) => agent.run(task, options)) : runInPage(task)
}

/** 接回界面刷新前开始的运行（见 RemoteAgent.listRuns）：补发所有的事件，返回运行的结果 */
export async function resumeAgentTask(runId: string, task: AgentTask): Promise<AgentResult | null> {
  const remote = await sidecarAgent()
  if (!remote) throw new Error('没有连上 Agent 进程，无法接回之前的运行')
  return followRemote(remote, task, (agent) => agent.attach(runId, task))
}

/** 打断不再需要的运行（如界面刷新前开始、接不回来的） */
export function cancelAgentRun(runId: string) {
  void sidecarAgent().then((agent) => agent?.cancel(runId))
}

/** 跟着 Agent 进程中的一次运行：连接断开时等重新连上，接回运行 */
async function followRemote(agent: RemoteAgent, task: AgentTask, start: (agent: RemoteAgent) => Promise<AgentResult | null>): Promise<AgentResult | null> {
  let attempt = start
  for (;;) {
    try {
      return await attempt(agent)
    }
    catch (error) {
      if (!(error instanceof RunDetachedError)) throw error
      const { runId, lastSeq } = error
      let next: RemoteAgent | null
      try {
        next = await nextSidecarConnection(RECONNECT_WAIT, task.abortSignal)
      }
      catch (reason) {
        // 等待中被打断：连上后告诉 Agent 进程
        void nextSidecarConnection(RECONNECT_WAIT).then((connected) => connected?.cancel(runId))
        throw reason
      }
      if (!next) throw error
      agent = next
      attempt = (connected) => connected.attach(runId, task, lastSeq)
    }
  }
}

/** 在界面中运行 Agent：只能在 Agent 进程中使用的技能（如 MCP 服务器）不可用 */
export function runInPage(task: AgentTask): Promise<AgentResult | null> {
  const { mode, models, skills, coding: _coding, ...rest } = task
  const options: AgentRunOptions = {
    ...rest,
    skills: skills.filter((skill) => !skill.sidecarOnly),
    host: agentHost,
    model: languageModelOf(models.executor),
    ...(models.router ? { routerModel: languageModelOf(models.router) } : {}),
    ...(models.vision ? { visionModel: languageModelOf(models.vision) } : {}),
    ...(models.audio ? { audioModel: languageModelOf(models.audio) } : {}),
  }
  return mode === 'proactive' ? runProactiveAgent(options) : runAgent(options)
}
