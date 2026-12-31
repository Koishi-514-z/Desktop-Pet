import type { LanguageModel, ModelMessage, StepResult, TextStreamPart, ToolExecutionOptions, ToolSet } from 'ai'
import type { PlanStep } from '@/agent/plan'
import type { AgentEvent, AgentResult, AgentRunOptions, DirectToolCall, RouteDecision, Skill, SkillContext, ToolCallRecord, ToolDisplay, UserHost } from '@/agent/types'
import { stepCountIs, streamText, tool } from 'ai'
import { z } from 'zod'
import { ASK_USER_TOOL, createAskUserTool } from '@/agent/ask'
import { compactToolMessages, CONTEXT_BUDGET } from '@/agent/compact'
import { extractDisplay } from '@/agent/context'
import type { StopReason } from '@/agent/prompts'
import { createLoopGuard } from '@/agent/loop'
import { createOutputStore, createReadOutputTool, FINAL_STEP_ERROR, modelOutputOf, READ_OUTPUT_TOOL, ToolRefusedError, wrapTools } from '@/agent/outputs'
import { attachPermissionFeedback, permissionReplyOf } from '@/agent/permissions'
import { createPlanTool, PLAN_TOOL, planProgress } from '@/agent/plan'
import { buildExecutorSystemPrompt, buildStepLimitNote, buildUserInputMessage, TRUNCATED_OUTPUT_NOTE } from '@/agent/prompts'
import { classifyFailure, createRetryPolicy, describeFailure, FAILURE_LABELS, sleep } from '@/agent/retry'
import { errorMessage, recentMessages } from '@/agent/utils'

// 工具执行阶段参考的最近消息条数
const EXECUTOR_CONTEXT_SIZE = 10
// 单次执行最多进行的 LLM 调用轮数（每轮可调用若干工具）；用完时再进行一轮不执行工具的总结。
// 原地打转由 loop.ts 单独检测，这里只是兜底，留出充足的余量：意图识别把大任务误判为简单任务时也不至于做到一半就停下
export const DEFAULT_MAX_STEPS = 20
// 需要查阅较多内容或较多步骤的任务（如了解一个项目）允许的轮数
export const COMPLEX_MAX_STEPS = 40
// 输出超过模型的长度上限、工具调用没有写完时，提醒精简后重试的次数
const MAX_TRUNCATION_RETRIES = 1
// 上下文超过模型的上限时，精简后重试的次数：每次把上下文的预算减半
const MAX_OVERFLOW_RETRIES = 2
// 工具参数（如代码）写到这么多字时开始显示编写进度
const PROGRESS_MIN_CHARS = 200
// 加载其他技能的工具名
export const LOAD_SKILLS_TOOL = 'load_skills'

/** 按意图识别的结果决定这次最多可以进行几轮工具调用 */
export function stepBudget(decision: Pick<RouteDecision, 'complex'>): number {
  return decision.complex ? COMPLEX_MAX_STEPS : DEFAULT_MAX_STEPS
}

/**
 * 跟随流式输出更新界面上的进度：模型思考、编写较长的工具参数（如一段代码）可能要几分钟，
 * 显示进度以免看起来像卡住了。同时取出流中的错误（流出错时 steps 只会报「没有输出」）。
 *
 * 执行过程的事件（每一轮、每次工具调用）也从流中按顺序发出：工具的回调与流中的事件不在同一处触发，
 * 混用时可能出现下一轮的工具调用先于上一轮的结束事件到达的情况
 */
async function followProgress(stream: AsyncIterable<TextStreamPart<ToolSet>>, options: {
  skillsLabel: () => string
  setStatus?: (status: string) => void
  onEvent?: (event: AgentEvent) => void
  stepOffset: number
  // 第几轮（从 0 开始）是不是停止执行工具后的总结，以及停止的原因
  summaryOf: (step: number) => StopReason | undefined
}) {
  const { skillsLabel, setStatus, onEvent, summaryOf } = options
  const inputLengths = new Map<string, number>()
  let step = options.stepOffset
  let startedAt = Date.now()
  let error: unknown
  for await (const part of stream) {
    switch (part.type) {
      case 'start-step':
        startedAt = Date.now()
        const summary = summaryOf(step)
        if (summary) {
          setStatus?.('正在总结执行结果')
          onEvent?.({ type: 'step-start', summary: true, ...(summary === 'loop' ? { reason: 'loop' as const } : {}) })
          break
        }
        // 上一步的工具设置的进度（如「正在运行脚本」）已经结束
        if (step > 0) setStatus?.(skillsLabel())
        onEvent?.({ type: 'step-start' })
        break
      case 'reasoning-delta':
        setStatus?.(`${skillsLabel()}（思考中…）`)
        break
      case 'tool-input-start':
        inputLengths.set(part.id, 0)
        onEvent?.({ type: 'tool-input', toolCallId: part.id, toolName: part.toolName, chars: 0 })
        break
      case 'tool-input-delta': {
        const previous = inputLengths.get(part.id) ?? 0
        const length = previous + part.delta.length
        inputLengths.set(part.id, length)
        if (length >= PROGRESS_MIN_CHARS) setStatus?.(`${skillsLabel()}（正在编写，已写 ${length} 字）`)
        // 参数较长时（如一段代码）在执行过程中显示编写进度，每写一段更新一次
        if (Math.floor(length / PROGRESS_MIN_CHARS) > Math.floor(previous / PROGRESS_MIN_CHARS)) {
          onEvent?.({ type: 'tool-input', toolCallId: part.id, toolName: '', chars: length })
        }
        break
      }
      case 'tool-call':
        onEvent?.({ type: 'tool-call', toolCallId: part.toolCallId, toolName: part.toolName, input: part.input })
        break
      case 'tool-result':
        onEvent?.({ type: 'tool-result', toolCallId: part.toolCallId, record: { toolName: part.toolName, input: part.input, output: part.output } })
        break
      case 'tool-error':
        onEvent?.({ type: 'tool-result', toolCallId: part.toolCallId, record: { toolName: part.toolName, input: part.input, error: errorMessage(part.error) } })
        break
      case 'finish-step':
        console.debug(`[agent] 第 ${step + 1} 步：${part.finishReason}，输出 ${part.usage.outputTokens ?? '?'} tokens，用时 ${((Date.now() - startedAt) / 1000).toFixed(1)} 秒`)
        onEvent?.({ type: 'step-finish', finishReason: part.finishReason, outputTokens: part.usage.outputTokens })
        step++
        break
      case 'error':
        error ??= part.error
        break
    }
  }
  if (error !== undefined) throw error
}

function createSkillContext(options: AgentRunOptions): SkillContext {
  const { model, visionModel, audioModel, host, abortSignal, requestPermission, askUser, attachImages, attachAudios, setStatus } = options
  return {
    model,
    visionModel: visionModel ?? model,
    audioModel: audioModel ?? model,
    host,
    abortSignal,
    // 技能只看到是否允许；用户拒绝时说明的要求由 withPermissionFeedback 交给模型
    requestPermission: requestPermission && (async (request) => permissionReplyOf(await requestPermission(request)).allowed),
    askUser,
    attachImages,
    attachAudios,
    setStatus,
  }
}

/**
 * 用户拒绝授权时说明的原因或要求（如「别覆盖，另存一份」）附在这次工具调用的结果中交给模型，模型照着调整做法后继续。
 * 每次调用用自己的运行上下文，说明不会记到同时进行的其他调用上
 */
function withPermissionFeedback(tools: ToolSet, requestPermission: UserHost['requestPermission']): ToolSet {
  if (!requestPermission) return tools
  return Object.fromEntries(Object.entries(tools).map(([name, item]) => {
    const { execute } = item
    if (!execute) return [name, item]
    const wrapped = {
      ...item,
      execute: async (input: unknown, options: ToolExecutionOptions) => {
        const context = options.experimental_context as SkillContext | undefined
        if (!context) return execute(input, options)
        const feedback: string[] = []
        const callContext: SkillContext = {
          ...context,
          requestPermission: async (request) => {
            const reply = permissionReplyOf(await requestPermission(request))
            if (!reply.allowed && reply.feedback) feedback.push(reply.feedback)
            return reply.allowed
          },
        }
        let output: unknown
        try {
          output = await execute(input, { ...options, experimental_context: callContext })
        }
        catch (error) {
          if (feedback.length && !context.abortSignal?.aborted) throw new Error(`${errorMessage(error)}（用户拒绝时说：${feedback.join('；')}）`)
          throw error
        }
        return feedback.length ? attachPermissionFeedback(output, feedback) : output
      },
    }
    return [name, wrapped as ToolSet[string]]
  }))
}

/** 合并多个技能的工具：多个技能共用同一个工具（如 read_file）时只保留一份；不同的工具重名时后者会被忽略 */
export function collectTools(skills: Skill[]): ToolSet {
  const tools: ToolSet = {}
  for (const skill of skills) {
    for (const [name, tool] of Object.entries(skill.tools)) {
      if (name in tools) {
        if (tools[name] !== tool) console.warn(`[agent] 技能 ${skill.id} 的工具 ${name} 与其他技能重名，已忽略`)
        continue
      }
      tools[name] = tool
    }
  }
  return tools
}

/**
 * 「加载技能」工具：意图识别只区分闲聊与任务，需要哪些技能由 LLM 根据技能目录调用这个工具加载；
 * 执行过程中也可能发现还需要其他技能——例如用户截图发来一段要求，读出图片内容后才知道要写 Word 文档。
 * 加载后，之后的步骤中就可以使用它们的工具（使用说明加入系统提示）
 */
function createLoadSkillsTool(available: Skill[], loaded: Map<string, Skill>, onLoaded: (skills: Skill[]) => void) {
  return tool({
    description: '加载「可以加载的技能」中的技能，加载后才能使用它们的工具（使用说明会加入系统提示）。需要多个技能时一次加载',
    inputSchema: z.object({
      skillIds: z.array(z.string()).min(1).describe('要加载的技能 id'),
      reason: z.string().describe('为什么需要这些技能，一句话'),
    }),
    execute: async ({ skillIds }) => {
      const unknown = skillIds.filter((id) => !available.some((skill) => skill.id === id))
      const added = available.filter((skill) => skillIds.includes(skill.id) && !loaded.has(skill.id))
      if (added.length === 0 && unknown.length) {
        throw new Error(`没有这些技能：${unknown.join('、')}。可以加载的技能：${available.filter((skill) => !loaded.has(skill.id)).map((skill) => skill.id).join('、')}`)
      }
      for (const skill of added) loaded.set(skill.id, skill)
      if (added.length) onLoaded(added)
      return {
        loaded: added.map((skill) => skill.name),
        note: '这些技能的使用说明已经加入系统提示，现在可以使用它们的工具了',
      }
    },
  })
}

/** 当前这一轮中已经执行完的工具调用（这一轮还没有结束） */
interface ExecutedCall {
  toolCallId: string
  toolName: string
  input: unknown
  output?: unknown
  error?: unknown
}

/**
 * 一次模型调用中正在执行的工具。请求中途出错（如网络断开）时，已经发出的工具调用仍在执行：
 * 等它们执行完，结果补进历史后再重试，以免重复执行
 */
function createInFlightTools() {
  const running = new Map<string, () => void>()
  const finished: Promise<void>[] = []
  return {
    start(toolCallId: string) {
      finished.push(new Promise((resolve) => running.set(toolCallId, resolve)))
    },
    finish(toolCallId: string) {
      running.get(toolCallId)?.()
      running.delete(toolCallId)
    },
    async settled() {
      // 流中出现工具调用后，要经过几个微任务才开始执行（才触发 start）：先等它们都开始
      await new Promise((resolve) => setTimeout(resolve, 0))
      await Promise.all(finished)
    },
  }
}

/**
 * 一轮中途出错时，这一轮中已经执行完的工具调用整理成的消息：重试前补进历史，模型知道它们已经执行过，不会重复执行
 * （如重复写入文件、重复新建待办）。结果与正常完成时一样经过工具的 toModelOutput（统一的长度上限）
 */
async function executedMessages(calls: ExecutedCall[], tools: ToolSet): Promise<ModelMessage[]> {
  if (calls.length === 0) return []
  const results = await Promise.all(calls.map(async ({ toolCallId, toolName, input, output, error }) => ({
    type: 'tool-result' as const,
    toolCallId,
    toolName,
    output: error !== undefined
      ? { type: 'error-text' as const, value: errorMessage(error) }
      : await modelOutputOf(tools[toolName], { toolCallId, input, output }),
  })))
  return [
    { role: 'assistant', content: calls.map(({ toolCallId, toolName, input }) => ({ type: 'tool-call' as const, toolCallId, toolName, input })) },
    { role: 'tool', content: results },
  ]
}

/**
 * 在消息的末尾追加用户的消息：最后一条已经是用户的消息时合并进去（部分服务商要求用户与模型的消息交替出现）
 */
function appendUserText(messages: ModelMessage[], text: string): ModelMessage[] {
  const last = messages.at(-1)
  if (last?.role !== 'user') return [...messages, { role: 'user', content: text }]
  const content = typeof last.content === 'string'
    ? `${last.content}\n\n${text}`
    : [...last.content, { type: 'text' as const, text }]
  return [...messages.slice(0, -1), { ...last, content }]
}

/**
 * 最后一轮（轮数用完后的总结）能不能用 toolChoice: 'none' 禁止调用工具。Anthropic 的适配器收到它时会把工具定义整个去掉，
 * 而带着工具调用的历史消息必须有工具定义，请求会被拒绝；这时只靠附在消息末尾的说明，调用了也不会执行（见 outputs.ts 的 wrapTools）
 */
function canDisableTools(model: LanguageModel): boolean {
  return typeof model === 'string' || !model.provider.startsWith('anthropic')
}

/**
 * 阶段二：工具执行。按技能的说明自主调用工具（可多轮），并总结执行结果。
 * options.skills 为所有可用的技能，preloaded 为开始时就加载的技能（意图识别选出的、消息中的附件需要的），
 * 还需要其他技能时由 LLM 用 load_skills 加载。plannedSteps 为意图识别拆出的步骤，写进系统提示供参考。
 * maxSteps 为最多进行的轮数，用完时任务还没完成，就再进行一轮：带着之前的全部消息，但不再执行工具，根据执行过程总结。
 * 在原地打转（用相同的参数反复调用同一个工具，见 loop.ts）时也这样停下来总结。
 *
 * 模型请求出错时按错误的类型重试（见 retry.ts），接着之前完成的轮次做；上下文超过模型的上限时精简较早的工具结果后重试。
 * 用户在执行中补充的消息（options.userInput）在一轮结束后取走、追加到消息的末尾，接着做
 */
export async function executeSkills(
  options: AgentRunOptions,
  preloaded: Skill[] = [],
  maxSteps = DEFAULT_MAX_STEPS,
  complex = false,
  plannedSteps: string[] = [],
): Promise<AgentResult> {
  const { model, messages, skills: available, onEvent, abortSignal } = options
  const loaded = new Map(preloaded.map((skill) => [skill.id, skill]))
  const toolCalls: ToolCallRecord[] = []
  const displays: ToolDisplay[] = []
  const recordedIds = new Set<string>()
  const context = createSkillContext(options)
  const loadedSkills = () => [...loaded.values()]
  const otherSkills = () => available.filter((skill) => !loaded.has(skill.id))

  if (loaded.size) onEvent?.({ type: 'skills-loaded', skills: loadedSkills() })
  const loadSkills = createLoadSkillsTool(available, loaded, () => {
    onEvent?.({ type: 'skills-loaded', skills: loadedSkills() })
  })
  // 执行计划：LLM 用 update_plan 制定与更新，界面上显示为执行过程中的清单
  let plan: PlanStep[] | undefined
  const updatePlan = createPlanTool((steps) => {
    plan = steps
    onEvent?.({ type: 'plan', steps })
  })
  // 结果附上计划的最终状态
  const withPlan = (result: AgentResult): AgentResult => (plan ? { ...result, plan } : result)

  // 交给模型的工具结果太长时截短，完整的结果保存在这里，模型可以用 read_tool_output 分段读取（见 outputs.ts）
  const outputs = createOutputStore()
  // 是否是最后一轮（轮数用完或者在原地打转被停下后的总结）：这一轮不再执行工具
  let finalStep = false
  // 提前停止执行工具的原因（在原地打转）
  let stopReason: StopReason | undefined
  // 是总结的轮次（从 0 开始的第几轮）与停止的原因
  const summarySteps = new Map<number, StopReason>()
  // 执行工具前的检查：最后一轮不再执行；在原地打转时不执行重复的调用，再次打转就停止执行工具
  const loopGuard = createLoopGuard()
  const guard = (toolName: string, input: unknown): string | undefined => {
    if (finalStep || stopReason) return FINAL_STEP_ERROR
    const check = loopGuard(toolName, input)
    if (check.action === 'run') return undefined
    if (check.action === 'stop') {
      console.warn(`[agent] 在原地打转（反复用相同的参数调用 ${toolName}），停止执行工具`)
      stopReason = 'loop'
    }
    return check.message
  }

  // 所有可用技能的工具都交给 streamText，每一步只启用已加载技能的工具；加载技能与制定计划的工具一直可用，
  // 界面支持提问时还可以向用户提问，有被截短的工具结果时可以分段读取
  const canAskUser = options.askUser !== undefined
  const tools = wrapTools(withPermissionFeedback({
    ...collectTools(available),
    [LOAD_SKILLS_TOOL]: loadSkills,
    [PLAN_TOOL]: updatePlan,
    [ASK_USER_TOOL]: createAskUserTool(),
    [READ_OUTPUT_TOOL]: createReadOutputTool(outputs),
  }, options.requestPermission), outputs, guard)
  const activeTools = () => [
    ...Object.keys(collectTools(loadedSkills())),
    ...(otherSkills().length ? [LOAD_SKILLS_TOOL] : []),
    PLAN_TOOL,
    ...(canAskUser ? [ASK_USER_TOOL] : []),
    ...(outputs.size ? [READ_OUTPUT_TOOL] : []),
  ]
  const skillsLabel = () => {
    const label = loaded.size ? `正在使用技能：${loadedSkills().map((skill) => skill.name).join('、')}` : '正在分析需要哪些技能'
    if (!plan) return label
    const { done, total } = planProgress(plan)
    return `${label} · 计划 ${done}/${total}`
  }

  // 已经完成的轮次（出错重试、输出被截断后重新生成时保留）
  const steps: StepResult<ToolSet>[] = []
  // 总结的那一轮是否已经开始、已经完成
  let summarizing = false
  const summarized = () => summarySteps.has(steps.length - 1)
  // 停止执行工具（轮数用完或者在原地打转）后的结果：summary 为最后一轮的总结；总结那一轮没有完成时，用之前最后的说明
  const stoppedResult = () => withPlan({
    skills: loadedSkills(),
    toolCalls,
    displays,
    summary: summarized() ? steps.at(-1)!.text.trim() || steps.at(-2)?.text.trim() || '' : steps.at(-1)?.text.trim() ?? '',
    ...(stopReason === 'loop' ? { stoppedForLoop: true } : { stepLimitReached: true }),
  })

  try {
    // 背景信息准备失败不影响执行
    const background = await Promise.resolve(options.background).catch(() => '')
    const now = new Date()
    // truncated：之前的输出因为超过长度上限被截断过，提醒模型精简；stepMessages 为这一轮交给模型的消息（技能据此生成使用说明）
    const userInput = options.userInput
    const system = (truncated: boolean, stepMessages: ModelMessage[]) => [
      buildExecutorSystemPrompt(loadedSkills(), {
        now,
        steps: plannedSteps,
        background,
        others: otherSkills(),
        maxSteps,
        complex,
        canAskUser,
        userInput: userInput !== undefined,
        messages: stepMessages,
        host: options.host,
      }),
      truncated ? TRUNCATED_OUTPUT_NOTE : '',
    ].filter(Boolean).join('\n\n')
    const disableTools = canDisableTools(model)

    // 交给模型的消息：对话上下文（只有文字），重试时接上之前完成的轮次
    let history = recentMessages(messages, EXECUTOR_CONTEXT_SIZE)
    let truncated = false
    let truncationRetries = 0
    // 上下文超过模型的上限时，精简较早的工具结果用的预算（每次减半），以及最近几轮保持原样
    let budget = CONTEXT_BUDGET
    let overflowRetries = 0
    let retry = createRetryPolicy()
    let retried = 0

    // 用户在执行中补充了消息、还有轮数（总结的那一轮不再接收）
    const hasUserInput = (done: number) => !summarizing && (userInput?.size ?? 0) > 0 && done < maxSteps

    while (true) {
      // 用户在执行中补充的消息：追加到消息的末尾
      const inputs = summarizing ? [] : (userInput?.take() ?? [])
      if (inputs.length) {
        onEvent?.({ type: 'user-input', inputs })
        history = appendUserText(history, buildUserInputMessage(inputs.map((input) => input.text)))
      }
      // 这次调用完成的轮次，以及当前这一轮（还没有结束）中已经执行完的工具调用
      const finished: StepResult<ToolSet>[] = []
      const executed = new Map<string, ExecutedCall>()
      const inFlight = createInFlightTools()
      const result = streamText({
        model,
        system: system(truncated, history),
        messages: history,
        tools,
        activeTools: activeTools(),
        // 每一步开始前按已加载的技能更新系统提示与可用的工具；上一步被截断时提醒精简。
        // 上下文超过预算时，精简较早的工具结果（只影响这一步交给模型的消息）。
        // 最后一轮（轮数用完或者在原地打转被停下）：工具定义照旧（带着工具调用的历史消息必须有工具定义），但不让调用，
        // 并在消息末尾说明要总结；系统提示与之前的消息不变，提示词缓存仍然可以命中
        prepareStep: ({ steps: previous, messages: stepMessages }) => {
          if (previous.at(-1)?.finishReason === 'length') truncated = true
          const index = steps.length + previous.length
          finalStep = stopReason !== undefined || index >= maxSteps
          if (finalStep) {
            summarizing = true
            summarySteps.set(index, stopReason ?? 'step-limit')
          }
          const compacted = compactToolMessages(stepMessages, budget, overflowRetries ? 1 : undefined)
          return {
            system: system(truncated, stepMessages),
            activeTools: activeTools(),
            messages: finalStep ? [...compacted, { role: 'user', content: buildStepLimitNote(plan, stopReason) }] : compacted,
            ...(finalStep && disableTools ? { toolChoice: 'none' as const } : {}),
          }
        },
        // 总结的那一轮之后结束；用户补充了消息时，这一轮结束后先停下，带着补充的消息接着做
        stopWhen: [stepCountIs(maxSteps + 1 - steps.length), () => summarizing, ({ steps: previous }) => hasUserInput(steps.length + previous.length)],
        // 出错后的重试在下面按错误的类型处理
        maxRetries: 0,
        temperature: 0,
        abortSignal,
        experimental_context: context,
        onStepFinish: (step) => {
          finished.push(step)
          executed.clear()
        },
        experimental_onToolCallStart: ({ toolCall }) => inFlight.start(toolCall.toolCallId),
        // 这里只记录工具调用的结果；界面上的执行过程由 followProgress 从流中按顺序发出
        experimental_onToolCallFinish: (event) => {
          const { toolName, toolCallId, input } = event.toolCall
          inFlight.finish(toolCallId)
          executed.set(toolCallId, event.success ? { toolCallId, toolName, input, output: event.output } : { toolCallId, toolName, input, error: event.error })
          // 加载技能、制定计划、读取被截短的结果只是执行过程中的步骤，不作为工具调用的结果交给角色扮演阶段（计划单独附在结果上）；
          // 被拒绝执行的调用（总结的那一轮中的、在原地打转时重复的）也不算
          const refused = !event.success && event.error instanceof ToolRefusedError
          if (toolName === PLAN_TOOL || toolName === READ_OUTPUT_TOOL || (toolName === LOAD_SKILLS_TOOL && event.success) || refused) {
            recordedIds.add(toolCallId)
            return
          }
          const record: ToolCallRecord = { toolName, input }
          if (event.success) {
            record.output = event.output
            const display = extractDisplay(event.output)
            if (display) displays.push(display)
          }
          else {
            record.error = errorMessage(event.error)
          }
          recordedIds.add(toolCallId)
          toolCalls.push(record)
        },
      })

      let failure: unknown
      try {
        await followProgress(result.fullStream, {
          skillsLabel,
          setStatus: options.setStatus,
          onEvent,
          stepOffset: steps.length,
          summaryOf: (step) => summarySteps.get(step),
        })
        abortSignal?.throwIfAborted()
      }
      catch (error) {
        if (abortSignal?.aborted) throw error
        failure = error
        // 已经发出的工具调用仍在执行，等它们执行完（中断时工具也会收到中断信号）
        await inFlight.settled()
        abortSignal?.throwIfAborted()
      }
      steps.push(...finished)

      if (failure !== undefined) {
        const classified = classifyFailure(failure)
        // 有进展（完成了新的一轮）时重新计算重试次数
        if (finished.length) retry = createRetryPolicy()
        let decision: { attempt: number, delayMs: number } | undefined
        if (classified.kind === 'context-overflow') {
          if (overflowRetries < MAX_OVERFLOW_RETRIES) {
            overflowRetries++
            budget = Math.floor(budget / 2)
            decision = { attempt: overflowRetries, delayMs: 0 }
          }
        }
        else {
          decision = retry(classified)
        }
        if (!decision) {
          console.warn('[agent] 模型请求出错，不再重试：', errorMessage(failure))
          // 总结的那一轮出错：角色扮演阶段仍然可以根据工具调用的结果回复
          if (summarizing) return stoppedResult()
          return withPlan({ skills: loadedSkills(), toolCalls, displays, summary: '', error: describeFailure(failure, classified, retried) })
        }

        retried++
        const reason = classified.kind === 'context-overflow' ? '上下文太长，精简后重试' : FAILURE_LABELS[classified.kind]
        console.warn(`[agent] 模型请求出错（${reason}），${decision.delayMs} 毫秒后第 ${decision.attempt} 次重试：`, errorMessage(failure))
        onEvent?.({ type: 'retry', attempt: decision.attempt, delayMs: decision.delayMs, reason, error: errorMessage(failure) })
        if (decision.delayMs > 0) {
          options.setStatus?.(`${skillsLabel()}（${reason}，${Math.ceil(decision.delayMs / 1000)} 秒后重试）`)
          await sleep(decision.delayMs, abortSignal)
          options.setStatus?.(skillsLabel())
        }
        // 接着完成了的轮次做；中途出错的那一轮中已经执行完的工具也补进历史
        history = [...history, ...(finished.at(-1)?.response.messages ?? []), ...await executedMessages([...executed.values()], tools)]
        continue
      }

      // 输出超过长度上限时，OpenAI 兼容的接口会丢弃没写完的工具调用，执行就此结束。
      // 这时带着之前的步骤与精简的提醒重新生成一次（只重试一次，避免长时间卡住）。总结的那一轮被截断时就用截断的总结
      const last = finished.at(-1)
      if (last?.finishReason === 'length' && truncationRetries < MAX_TRUNCATION_RETRIES && !summarizing && steps.length < maxSteps) {
        console.warn('[agent] 输出超过了模型的长度上限，没有写完，提醒精简后重试')
        truncationRetries++
        truncated = true
        history = [...history, ...(finished.at(-2)?.response.messages ?? [])]
        continue
      }
      // 用户在执行中补充了消息（模型已经写完总结时也一样）：带着之前的轮次接着做
      if (hasUserInput(steps.length)) {
        history = [...history, ...(last?.response.messages ?? [])]
        continue
      }
      break
    }

    // 参数校验失败、调用了不存在的工具等情况不会执行工具，也就不会触发上面的回调，这里从步骤记录中补上
    // （制定计划的参数有误时，模型会看到错误并改正，不交给角色扮演阶段）
    for (const part of steps.flatMap((step) => step.content)) {
      if (part.type !== 'tool-error' || part.toolName === PLAN_TOOL || recordedIds.has(part.toolCallId)) continue
      toolCalls.push({ toolName: part.toolName, input: part.input, error: errorMessage(part.error) })
    }

    // 轮数用完了（或者在原地打转被停下）：最后一轮是总结
    if (summarized()) {
      console.warn(stopReason === 'loop' ? '[agent] 在原地打转，已经停下，根据执行过程总结' : `[agent] ${maxSteps} 轮工具调用已经用完，根据执行过程总结`)
      return stoppedResult()
    }
    const last = steps.at(-1)
    if (last?.finishReason === 'length' && last.toolCalls.length === 0) {
      return withPlan({
        skills: loadedSkills(),
        toolCalls,
        displays,
        summary: last.text,
        error: '模型的输出超过了单次输出的长度上限，内容没有写完，精简后重试仍然不够。可以把任务拆成几部分分别完成（如先做前几页），或者换用输出上限更高的模型',
      })
    }
    return withPlan({ skills: loadedSkills(), toolCalls, displays, summary: last?.text ?? '' })
  }
  catch (error) {
    if (abortSignal?.aborted) throw error
    return withPlan({ skills: loadedSkills(), toolCalls, displays, summary: '', error: errorMessage(error) })
  }
}

/** 直接调用指定工具（不经过 LLM 选择工具），结果同样交给角色扮演阶段润色 */
export async function executeDirectCall(options: AgentRunOptions, call: DirectToolCall): Promise<AgentResult> {
  const { messages, skills, onEvent, abortSignal } = options

  const skill = skills.find((s) => s.id === call.skillId)
  if (!skill) throw new Error(`技能 ${call.skillId} 未启用`)
  const tool = skill.tools[call.toolName]
  if (!tool?.execute) throw new Error(`技能 ${call.skillId} 中没有可执行的工具 ${call.toolName}`)

  onEvent?.({ type: 'skills-loaded', skills: [skill] })
  const toolCallId = `direct-${Date.now()}`
  onEvent?.({ type: 'tool-call', toolCallId, toolName: call.toolName, input: call.input })

  const record: ToolCallRecord = { toolName: call.toolName, input: call.input }
  const displays: ToolDisplay[] = []
  try {
    const context = createSkillContext(options)
    const result = tool.execute(call.input, {
      toolCallId,
      messages,
      abortSignal,
      experimental_context: context,
    })
    // execute 也可以是流式返回的异步迭代器，此时以最后一个值为结果
    let output: unknown
    if (result && typeof result === 'object' && Symbol.asyncIterator in result) {
      for await (const value of result as AsyncIterable<unknown>) output = value
    }
    else {
      output = await result
    }
    record.output = output
    const display = extractDisplay(output)
    if (display) displays.push(display)
  }
  catch (error) {
    if (abortSignal?.aborted) throw error
    record.error = errorMessage(error)
  }

  onEvent?.({ type: 'tool-result', toolCallId, record })
  return { skills: [skill], toolCalls: [record], displays, summary: '' }
}
