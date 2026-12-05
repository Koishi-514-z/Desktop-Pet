import type { RouteDecision } from '@/agent/types'

/** 只测意图识别（route），还是意图识别加工具执行（full） */
export type EvalMode = 'route' | 'full'

/** 工具的模拟结果：固定的值，或者根据参数生成 */
export type StubOutput = unknown

export interface EvalExpect {
  /** 是任务（需要技能）还是闲聊 */
  task: boolean
  /** 意图识别应该预先加载的技能 id；「a|b」表示其中之一即可 */
  skills?: string[]
  /** 意图识别是否应该判断为需要较多步骤的复杂任务 */
  complex?: boolean
  /** 执行中应该调用的工具；「a|b」表示其中之一即可（只在完整模式下检查） */
  tools?: string[]
  /** 执行中不应该调用的工具 */
  notTools?: string[]
  /** 最多可以用几轮工具调用 */
  maxRounds?: number
}

export interface EvalCase {
  /** 唯一的名字，如 weather-tomorrow；EVAL_FILTER 可以按名字或标签筛选 */
  id: string
  /** 分类标签，如 chat、weather、multi-step */
  tags: string[]
  /** 之前的对话（桌宠的回复中可以附上工具调用记录，见 appendToolLog） */
  history?: { role: 'user' | 'assistant', content: string }[]
  /** 用户的最新消息 */
  input: string
  /** 用户在输入框旁指定的技能：意图识别选出的技能中一定包含它们，执行阶段一定要使用 */
  requestedSkills?: string[]
  /** 交给工具执行阶段的背景信息，如从长期记忆中想起的事 */
  background?: string
  /** 执行中向用户提问（ask_user）时用户的回答；省略时当作用户没有回答 */
  answer?: string
  /** 这条用例中工具的模拟结果：工具名 → 结果，或者根据参数生成结果的函数；覆盖 stubs.ts 中默认的结果 */
  stubs?: Record<string, StubOutput | ((input: Record<string, unknown>) => StubOutput)>
  expect: EvalExpect
  /** 其他检查（只在完整模式下进行）：返回没有通过的原因，通过时返回 undefined */
  check?: (observation: Observation) => string | undefined
}

/** 一次工具调用 */
export interface ToolCall {
  name: string
  input: Record<string, unknown>
}

/** 跑一条用例时观察到的情况 */
export interface Observation {
  /** 对用户消息的意图识别结果（读出图片后的再次判断不算） */
  route?: RouteDecision
  /** 开始执行时预先加载的技能 */
  preloaded: string[]
  /** 执行中用 load_skills 加载的技能 */
  loadedLater: string[]
  /** 调用过的工具，按顺序（包括 load_skills、update_plan、ask_user） */
  calls: ToolCall[]
  /** 失败的工具调用次数（参数不对、工具出错） */
  toolErrors: number
  /** 工具执行的轮数（不含轮数用完后的总结） */
  rounds: number
  /** 执行阶段的错误 */
  error?: string
  stepLimitReached: boolean
  /** 执行阶段的总结 */
  summary: string
}

/** 没有通过的原因。intent：闲聊 / 任务判断错误；routing：预先加载的技能、复杂程度；execution：工具执行；error：运行出错（网络、配额等） */
export interface Failure {
  kind: 'intent' | 'routing' | 'execution' | 'error'
  message: string
}

export interface Usage {
  /** 调用模型的次数 */
  calls: number
  inputTokens: number
  /** 输入中命中服务商缓存的部分 */
  cachedInputTokens: number
  outputTokens: number
}

export interface CaseResult {
  id: string
  tags: string[]
  pass: boolean
  failures: Failure[]
  task?: boolean
  complex?: boolean
  /** 意图识别选出的技能 */
  skills: string[]
  preloaded: string[]
  loadedLater: string[]
  /** 调用过的工具，按顺序 */
  tools: string[]
  toolErrors: number
  rounds: number
  usage: Usage
  /** 用时（毫秒） */
  ms: number
}

export interface Ratio {
  correct: number
  total: number
}

export interface ReportSummary {
  total: number
  passed: number
  /** 运行出错（网络、配额等）的用例数，不计入下面的准确率 */
  errors: number
  /** 闲聊 / 任务判断正确 */
  intent: Ratio
  /** 有技能期望的任务：判断为任务，并且预先加载了需要的技能 */
  routing: Ratio
  /** 完整模式下的任务：执行检查都通过 */
  execution: Ratio
  /** 每条用例的平均值（不含运行出错的） */
  average: Usage & { rounds: number, ms: number }
}

export interface EvalReport {
  version: 1
  startedAt: string
  /** 模式与模型相同的结果才互相比较 */
  key: string
  mode: EvalMode
  model: string
  routerModel: string | null
  summary: ReportSummary
  cases: CaseResult[]
}
