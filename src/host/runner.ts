import type { ModelMessage } from 'ai'
import type { RunModels } from '@/agent/remote/protocol'
import type { AgentEvent, AgentResult, AgentRunOptions, DirectToolCall, Skill, SkillHost } from '@/agent/types'
import { runAgent, runProactiveAgent } from '@/agent'
import { agentHost } from '@/host'
import { sidecarAgent } from '@/host/sidecar'
import { languageModelOf } from '@/utils/llm'

/**
 * 一次 Agent 运行（意图识别与工具执行，见 agent/index.ts 的 runAgent）。
 * 模型以 ModelSpec 传入、技能以技能对象传入，在 Agent 进程中运行时只把 id 与连接信息发过去
 */
export interface AgentTask extends SkillHost {
  /** chat：用户的请求；proactive：主动交互前获取信息（技能只保留了读取信息的工具） */
  mode?: 'chat' | 'proactive'
  models: RunModels
  skills: Skill[]
  messages: ModelMessage[]
  directCall?: DirectToolCall
  requestedSkills?: string[]
  /** 背景信息（如相关的记忆），可以是还在准备的 Promise */
  background?: string | Promise<string>
  onEvent?: (event: AgentEvent) => void
  abortSignal?: AbortSignal
}

/**
 * 运行 Agent：桌面应用中在 Agent 进程（sidecar）中运行；没有连上 Agent 进程（如在浏览器中开发、
 * Agent 进程没有启动或版本不同）时在界面中运行，两种方式的结果相同
 */
export async function runAgentTask(task: AgentTask): Promise<AgentResult | null> {
  const remote = await sidecarAgent()
  return remote ? remote.run(task) : runInPage(task)
}

/** 在界面中运行 Agent */
export function runInPage(task: AgentTask): Promise<AgentResult | null> {
  const { mode, models, ...rest } = task
  const options: AgentRunOptions = {
    ...rest,
    host: agentHost,
    model: languageModelOf(models.executor),
    ...(models.router ? { routerModel: languageModelOf(models.router) } : {}),
    ...(models.vision ? { visionModel: languageModelOf(models.vision) } : {}),
    ...(models.audio ? { audioModel: languageModelOf(models.audio) } : {}),
  }
  return mode === 'proactive' ? runProactiveAgent(options) : runAgent(options)
}
