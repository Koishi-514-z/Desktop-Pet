import type { LanguageModel, ModelMessage, Tool } from 'ai'
import type { AgentEvent, Skill } from '@/agent/types'
import type { KnowledgeDocument } from '@/knowledge/api'
import type { Provider } from '@/stores/providers'
import type { CaseResult, EvalCase, EvalMode, Failure, Observation, Usage } from './types'
import { existsSync, readFileSync } from 'node:fs'
import { wrapLanguageModel } from 'ai'
import { createPinia, setActivePinia } from 'pinia'
import { preloadedSkills, runAgent } from '@/agent'
import { routeIntent } from '@/agent/router'
import { builtinSkills } from '@/agent/skills'
import { errorMessage } from '@/agent/utils'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useToolsStore } from '@/stores/tools'
import { resolveLanguageModel } from '@/utils/llm'
import { defaultStub, REAL_TOOLS } from './stubs'

/**
 * Agent 评测：用真实的模型跑 cases.ts 中的用例，检查意图识别（闲聊还是任务、预先加载了哪些技能）
 * 与工具执行（调用了哪些工具、有没有出错、用了几轮），统计准确率、token 用量与耗时。
 * 工具不会真正执行（见 stubs.ts），所以评测不会改动电脑上的任何东西。
 */

/** 评测配置文件（含 API Key，不提交到仓库），可以用环境变量 EVAL_CONFIG 指定其他路径 */
export const DEFAULT_CONFIG_PATH = 'evals/eval.config.json'
/** 每条用例最长运行多久 */
export const CASE_TIMEOUT = 240_000

// 意图识别出错、输出无法解析时 RouteDecision 中的 reason（见 agent/index.ts 与 agent/router.ts）
const ROUTER_FAILED_REASON = '意图识别失败，交给执行模块判断'
const UNPARSEABLE_REASON = '无法解析意图识别结果'

// ===== 配置与模型 =====

export interface ModelConfig {
  protocol: 'openai' | 'anthropic' | 'google'
  baseUrl: string
  apiKey: string
  model: string
}

export interface EvalConfig {
  /** 对话模型：工具执行使用它（与应用中一样，没有单独设置时意图识别也用它） */
  model: ModelConfig
  /** 意图识别使用的模型（应用中 Skills → 意图识别模型），省略时与 model 相同 */
  routerModel?: ModelConfig | null
}

function isModelConfig(value: unknown): value is ModelConfig {
  const config = value as Partial<ModelConfig> | null
  return !!config && ['openai', 'anthropic', 'google'].includes(config.protocol ?? '')
    && typeof config.baseUrl === 'string' && typeof config.apiKey === 'string' && typeof config.model === 'string' && !!config.model
}

/** 读取评测配置；没有配置文件时返回 null。格式见 eval.config.example.json */
export function loadEvalConfig(path = process.env.EVAL_CONFIG || DEFAULT_CONFIG_PATH): EvalConfig | null {
  if (!existsSync(path)) return null
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<EvalConfig>
  if (!isModelConfig(raw.model)) throw new Error(`${path} 中的 model 格式不对：需要 protocol（openai、anthropic 或 google）、baseUrl、apiKey、model`)
  if (raw.routerModel && !isModelConfig(raw.routerModel)) throw new Error(`${path} 中的 routerModel 格式不对`)
  return { model: raw.model, routerModel: raw.routerModel ?? null }
}

/** 按配置创建模型，与应用中的创建方式相同（见 utils/llm.ts） */
export function createModel(config: ModelConfig, id: string): LanguageModel {
  const provider = {
    id,
    name: id,
    category: 'llm',
    protocol: config.protocol,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    models: [],
    selectedModelId: config.model,
    isValid: true,
    validator: async () => true,
    listModels: async () => [],
  } as unknown as Provider
  return resolveLanguageModel(provider)
}

type LanguageModelInstance = Parameters<typeof wrapLanguageModel>[0]['model']

/** 用量中的一项：AI SDK 的 v3 格式是 { total, cacheRead, ... } 对象，旧的格式是数字 */
function tokenCount(value: unknown, field = 'total'): number {
  if (typeof value === 'number') return field === 'total' ? value : 0
  const count = (value as Record<string, unknown> | null)?.[field]
  return typeof count === 'number' ? count : 0
}

export function emptyUsage(): Usage {
  return { calls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
}

/** 包一层统计用量的中间件：每条用例各自统计调用次数与 token */
export function countUsage(model: LanguageModel, usage: Usage): LanguageModel {
  const add = (raw: unknown) => {
    const { inputTokens, outputTokens } = (raw ?? {}) as { inputTokens?: unknown, outputTokens?: unknown }
    usage.inputTokens += tokenCount(inputTokens)
    usage.cachedInputTokens += tokenCount(inputTokens, 'cacheRead')
    usage.outputTokens += tokenCount(outputTokens)
  }
  return wrapLanguageModel({
    model: model as LanguageModelInstance,
    middleware: {
      specificationVersion: 'v3',
      wrapGenerate: async ({ doGenerate }) => {
        usage.calls++
        const result = await doGenerate()
        add(result.usage)
        return result
      },
      wrapStream: async ({ doStream }) => {
        usage.calls++
        const { stream, ...rest } = await doStream()
        return {
          ...rest,
          stream: stream.pipeThrough(new TransformStream({
            transform(part, controller) {
              if (part.type === 'finish') add(part.usage)
              controller.enqueue(part)
            },
          })),
        }
      },
    },
  })
}

// ===== 评测环境 =====

/** 评测中授权的文件夹（技能的使用说明会写上它们） */
export const EVAL_FOLDERS = [
  { name: '桌面', path: 'C:\\Users\\me\\Desktop' },
  { name: '文档', path: 'C:\\Users\\me\\Documents' },
  { name: '下载', path: 'C:\\Users\\me\\Downloads' },
  { name: '图片', path: 'C:\\Users\\me\\Pictures' },
]

const KNOWLEDGE_DOCUMENTS: KnowledgeDocument[] = [
  { name: '报销制度.docx', format: 'docx', chunks: 18 },
  { name: '2026 项目计划.pptx', format: 'pptx', chunks: 24 },
  { name: '员工手册.pdf', format: 'pdf', chunks: 96 },
].map((document, index) => ({
  ...document,
  id: 3 - index,
  file: `${index}.${document.format}`,
  source: null,
  size: 200_000,
  hash: `hash-${index}`,
  chars: document.chunks * 500,
  embedded: document.chunks,
  addedAt: Date.UTC(2026, 10, 1),
  indexedAt: Date.UTC(2026, 10, 1),
}))

/**
 * 准备一台「典型的 Windows 电脑」：授权了桌面、文档、下载、图片，装有 Python、Node.js 与 Microsoft Office，
 * 知识库中有几份文档。技能的使用说明根据这些信息生成，没有它们时模型会以为做不到
 */
export function setupEvalEnvironment() {
  setActivePinia(createPinia())
  const tools = useToolsStore()
  tools.fileRoots = EVAL_FOLDERS
  tools.scriptRuntimes = [
    { kind: 'Python 脚本', path: 'C:\\Users\\me\\AppData\\Local\\Programs\\Python\\Python312\\python.exe' },
    { kind: 'JavaScript（Node.js）', path: 'C:\\Program Files\\nodejs\\node.exe' },
    { kind: 'PowerShell 脚本', path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
    { kind: '批处理', path: 'C:\\Windows\\System32\\cmd.exe' },
    { kind: 'Shell 脚本', path: null },
  ]
  tools.officeSupport = { word: true, excel: true, powerpoint: true, pythonLibraries: ['python-docx', 'openpyxl', 'python-pptx'], pdfBrowser: 'Microsoft Edge' }
  useKnowledgeStore().documents = KNOWLEDGE_DOCUMENTS
}

/**
 * 把技能的工具换成模拟的：工具的说明与参数不变（模型看到的和平时一样），执行时返回模拟结果。
 * 多个技能共用的工具对象（如 read_file）只换一次，保持共用
 */
export function stubSkills(skills: readonly Skill[], overrides: EvalCase['stubs'] = {}): Skill[] {
  const stubbed = new Map<Tool, Tool>()
  const stub = (name: string, original: Tool): Tool => {
    if (REAL_TOOLS.has(name) && !(name in overrides)) return original
    const existing = stubbed.get(original)
    if (existing) return existing
    const override = overrides[name]
    const replacement = {
      ...original,
      execute: async (input: unknown) => {
        const args = (input ?? {}) as Record<string, unknown>
        if (override === undefined) return defaultStub(name, args)
        return typeof override === 'function' ? (override as (input: Record<string, unknown>) => unknown)(args) : override
      },
    } as Tool
    stubbed.set(original, replacement)
    return replacement
  }
  return skills.map((skill) => ({
    ...skill,
    // 描述可能是根据当前状态生成的（如知识库中的文档目录），这里取当下的值
    description: skill.description,
    tools: Object.fromEntries(Object.entries(skill.tools).map(([name, tool]) => [name, stub(name, tool)])),
  }))
}

export function caseMessages(testCase: EvalCase): ModelMessage[] {
  return [...(testCase.history ?? []), { role: 'user', content: testCase.input }]
}

/** 按用例名或标签筛选（EVAL_FILTER，多个用逗号分隔） */
export function filterCases(cases: EvalCase[], filter = ''): EvalCase[] {
  const words = filter.split(',').map((word) => word.trim()).filter(Boolean)
  if (words.length === 0) return cases
  return cases.filter((testCase) => words.some((word) => testCase.id.includes(word) || testCase.tags.includes(word)))
}

// ===== 跑一条用例 =====

export interface RunOptions {
  mode: EvalMode
  /** 对话模型（工具执行） */
  model: LanguageModel
  /** 意图识别模型，省略时用 model */
  routerModel?: LanguageModel
  /** 可用的技能，默认为全部内置技能 */
  skills?: readonly Skill[]
  timeoutMs?: number
}

/** 从 Agent 的事件中记下观察到的情况 */
function observe(observation: Observation, event: AgentEvent, state: { executing: boolean }) {
  switch (event.type) {
    case 'routed':
      // 第一次是对用户消息的意图识别；读出图片后的再次判断不算
      observation.route ??= event.decision
      break
    case 'skills-loaded': {
      const ids = event.skills.map((skill) => skill.id)
      if (!state.executing) observation.preloaded = ids
      else observation.loadedLater = [...new Set([...observation.loadedLater, ...ids.filter((id) => !observation.preloaded.includes(id))])]
      break
    }
    case 'step-start':
      state.executing = true
      if (!event.summary) observation.rounds++
      break
    case 'tool-call':
      observation.calls.push({ name: event.toolName, input: (event.input ?? {}) as Record<string, unknown> })
      break
    case 'tool-result':
      if (event.record.error !== undefined) observation.toolErrors++
      break
  }
}

/** 「a|b」：其中之一在列表中即可 */
function matches(group: string, names: string[]): boolean {
  return group.split('|').some((name) => names.includes(name.trim()))
}

/** 对照期望检查观察到的情况，返回没有通过的原因 */
export function scoreCase(testCase: EvalCase, observation: Observation, mode: EvalMode): Failure[] {
  const want = testCase.expect
  const failures: Failure[] = []
  const { route } = observation

  if (!route) {
    failures.push({ kind: 'intent', message: '没有得到意图识别的结果' })
  }
  else {
    if (route.reason === ROUTER_FAILED_REASON) failures.push({ kind: 'intent', message: '意图识别出错，交给了执行模块判断' })
    else if (route.reason === UNPARSEABLE_REASON) failures.push({ kind: 'intent', message: '意图识别的输出无法解析' })
    if (route.task !== want.task) failures.push({ kind: 'intent', message: want.task ? '应该是任务，判断成了闲聊' : '应该是闲聊，判断成了任务' })
  }

  if (want.task && route?.task) {
    const missing = (want.skills ?? []).filter((group) => !matches(group, observation.preloaded))
    if (missing.length) failures.push({ kind: 'routing', message: `没有预先加载技能：${missing.join('、')}（加载了：${observation.preloaded.join('、') || '无'}）` })
    if (want.complex !== undefined && (route.complex === true) !== want.complex) {
      failures.push({ kind: 'routing', message: want.complex ? '应该判断为复杂任务' : '不应该判断为复杂任务' })
    }
  }

  if (mode === 'full' && want.task) {
    const called = observation.calls.map((call) => call.name)
    if (observation.error !== undefined) failures.push({ kind: 'execution', message: `执行出错：${observation.error}` })
    if (observation.stepLimitReached) failures.push({ kind: 'execution', message: '工具调用的轮数用完了，任务没有完成' })
    const missing = (want.tools ?? []).filter((group) => !matches(group, called))
    if (missing.length) failures.push({ kind: 'execution', message: `没有调用：${missing.join('、')}（调用了：${called.join('、') || '无'}）` })
    const forbidden = (want.notTools ?? []).filter((name) => called.includes(name))
    if (forbidden.length) failures.push({ kind: 'execution', message: `不应该调用：${forbidden.join('、')}` })
    if (want.maxRounds !== undefined && observation.rounds > want.maxRounds) {
      failures.push({ kind: 'execution', message: `用了 ${observation.rounds} 轮，超过了 ${want.maxRounds} 轮` })
    }
    const custom = testCase.check?.(observation)
    if (custom) failures.push({ kind: 'execution', message: custom })
  }
  return failures
}

/**
 * 跑一条用例。route 模式只调用意图识别；full 模式与应用中一样调用 runAgent（意图识别 + 工具执行，不含角色回复），
 * 工具换成模拟的。运行出错（网络、配额、超时等）时记为 error，不算模型判断错误
 */
export async function runCase(testCase: EvalCase, options: RunOptions): Promise<CaseResult> {
  const startedAt = Date.now()
  const usage = emptyUsage()
  const model = countUsage(options.model, usage)
  const routerModel = options.routerModel ? countUsage(options.routerModel, usage) : undefined
  const skills = stubSkills(options.skills ?? builtinSkills, testCase.stubs)
  const messages = caseMessages(testCase)
  const abortSignal = AbortSignal.timeout(options.timeoutMs ?? CASE_TIMEOUT)
  const observation: Observation = { preloaded: [], loadedLater: [], calls: [], toolErrors: 0, rounds: 0, stepLimitReached: false, summary: '' }

  let failures: Failure[]
  try {
    if (options.mode === 'route') {
      // 与应用中一样：用户指定的技能交给意图识别，结果中一定包含它们
      const requested = skills.filter((skill) => testCase.requestedSkills?.includes(skill.id))
      const decision = await routeIntent({ model: routerModel ?? model, messages, skills, requested, abortSignal })
      observation.route = decision
      if (decision.task) observation.preloaded = preloadedSkills({ messages, skills }, decision).map((skill) => skill.id)
    }
    else {
      const state = { executing: false }
      const result = await runAgent({
        model,
        routerModel,
        messages,
        skills,
        requestedSkills: testCase.requestedSkills,
        background: testCase.background,
        abortSignal,
        onEvent: (event) => observe(observation, event, state),
        askUser: async () => testCase.answer ?? null,
        requestPermission: async () => true,
        setStatus: () => {},
      })
      if (result) {
        observation.error = result.error
        observation.stepLimitReached = result.stepLimitReached === true
        observation.summary = result.summary
      }
    }
    failures = scoreCase(testCase, observation, options.mode)
  }
  catch (error) {
    failures = [{ kind: 'error', message: `运行出错：${errorMessage(error)}` }]
  }

  return {
    id: testCase.id,
    tags: testCase.tags,
    pass: failures.length === 0,
    failures,
    ...(observation.route ? { task: observation.route.task, complex: observation.route.complex === true } : {}),
    skills: observation.route?.skills ?? [],
    preloaded: observation.preloaded,
    loadedLater: observation.loadedLater,
    tools: observation.calls.map((call) => call.name),
    toolErrors: observation.toolErrors,
    rounds: observation.rounds,
    usage,
    ms: Date.now() - startedAt,
  }
}
