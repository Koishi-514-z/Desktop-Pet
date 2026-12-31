import type { ModelMessage } from 'ai'
import type { AgentHost } from '@/agent/host'
import type { AgentEvent, AgentResult, DirectToolCall, Skill, SkillHost, UserInput } from '@/agent/types'
import type { NamedFolder } from '@/files/types'
import type { McpServers, McpServerStatus } from '@/mcp/config'
import type { ModelSpec, ModelUsageSource } from '@/utils/language-models'
import type { SearchSettings } from '@/web/types'

/**
 * 界面与 Agent 进程（sidecar）之间的协议：通过本机的 WebSocket 用 birpc 双向调用。
 * - 界面调用 Agent 进程运行 Agent（runAgent），打断时发送 cancel，用户在执行中补充的消息用 steer 发送；
 * - Agent 进程回调界面：使用宿主的能力（host）、请求授权与提问（skillHost）、报告进度（event）与用量（usage）；
 * - 界面把 MCP 服务器的配置发给 Agent 进程（configureMcp），由 Agent 进程连接服务器并报告状态（mcpStatus）。
 * 两边各自实现：Agent 进程一侧见 remote/server.ts，界面一侧见 src/host/remote.ts。
 *
 * 运行属于 Agent 进程而不属于某个连接（见 remote/runs.ts）：界面断开（如刷新、WebView 崩溃）后运行继续，
 * 进度事件带着序号记下来；界面重新连接后用 attachRun 接回，补发断开期间的事件，之后照常收到事件与结果。
 *
 * 版本不同（如开发时 Agent 进程还没重新构建）时界面不使用 Agent 进程，在界面中运行 Agent。
 */
export const PROTOCOL_VERSION = 8

/** 一次运行用到的模型：工具执行之外的几个可以单独指定，省略时用工具执行的模型 */
export interface RunModels {
  executor: ModelSpec
  router?: ModelSpec
  vision?: ModelSpec
  audio?: ModelSpec
}

/** 编程技能的设置（编程工具见 sidecar/coding/） */
export interface CodingSettings {
  /** 编程工具使用的模型；null 表示使用编程工具自己配置的模型，省略时使用工具执行的模型 */
  model?: ModelSpec | null
  /** 编程工具（OpenCode）的路径；省略时按 PATH 查找 opencode */
  command?: string
}

/** 编程工具是否可用（见 codingStatus） */
export interface CodingAgentStatus {
  /** 找到了编程工具 */
  found: boolean
  /** 实际运行的程序 */
  path?: string
  /** 版本，如 1.19.6 */
  version?: string
  /** 找不到或无法运行的原因 */
  error?: string
}

/**
 * 宿主的状态：宿主中读取状态的同步方法（如授权的文件夹），每次运行开始时由界面读取一份，
 * Agent 进程中直接使用（见 remote/host.ts）
 */
export interface HostState {
  files: { roots: ReturnType<AgentHost['files']['roots']> }
  scripts: { runtimes: ReturnType<AgentHost['scripts']['runtimes']> }
  office: { support: ReturnType<AgentHost['office']['support']> }
  /** search：搜索服务的设置，Agent 进程直接调用搜索服务（见 sidecar/web.ts） */
  web: { canSearch: boolean, search?: SearchSettings }
  knowledge: { documents: ReturnType<AgentHost['knowledge']['documents']>, canEmbed: boolean }
  background: { tasks: ReturnType<AgentHost['background']['tasks']> }
}

/** 宿主之外，界面另外交给 Agent 进程的设置 */
export interface HostSettings {
  search?: SearchSettings
}

export function readHostState(host: AgentHost, settings: HostSettings = {}): HostState {
  return {
    files: { roots: host.files.roots() },
    scripts: { runtimes: host.scripts.runtimes() },
    office: { support: host.office.support() },
    web: { canSearch: host.web.canSearch(), ...(settings.search ? { search: settings.search } : {}) },
    knowledge: { documents: host.knowledge.documents(), canEmbed: host.knowledge.canEmbed() },
    background: { tasks: host.background.tasks() },
  }
}

/** 宿主的命名空间：界面只接受这些命名空间中的方法调用 */
export const HOST_NAMESPACES = [
  'files', 'scripts', 'office', 'documents', 'images', 'audio', 'screen', 'guide', 'apps', 'diagnostics', 'web', 'research', 'tasks', 'schedules', 'memory', 'knowledge', 'background',
] as const satisfies readonly (keyof AgentHost)[]

// 宿主新增了命名空间而这里没有列出时报类型错误
type Expect<T extends true> = T
export type AllHostNamespacesListed = Expect<Exclude<keyof AgentHost, (typeof HOST_NAMESPACES)[number]> extends never ? true : false>

/** 收发编码后的消息的通道（如一个 WebSocket 连接） */
export interface TextChannel {
  post: (message: string) => void
  on: (handler: (message: string) => void) => void
  off?: (handler: (message: string) => void) => void
}

/** 界面提供给技能的回调（见 SkillHost；授权请求的回应带着用户拒绝时的说明，见 UserHost） */
export type SkillHostName = keyof SkillHost
export const SKILL_HOST_NAMES = ['requestPermission', 'askUser', 'attachImages', 'attachAudios', 'setStatus'] as const satisfies readonly SkillHostName[]
/** 不需要结果的回调：与进度事件一起按序号记下，界面接回运行时补发 */
export type SkillHostEventName = 'attachImages' | 'attachAudios' | 'setStatus'

/** 发给 Agent 进程的一次运行 */
export interface RunRequest {
  runId: string
  /** chat：用户的请求（意图识别与工具执行，见 runAgent）；proactive：主动交互前获取信息（见 runProactiveAgent） */
  mode: 'chat' | 'proactive'
  models: RunModels
  /** 可用的技能 id；主动交互时由 Agent 进程只保留其中读取信息的工具 */
  skills: string[]
  messages: ModelMessage[]
  directCall?: DirectToolCall
  requestedSkills?: string[]
  /** 是否有背景信息：有时 Agent 进程在需要时向界面要（界面可能还在准备，如检索记忆） */
  background: boolean
  /** 界面提供了哪些回调；没有提供的，需要授权的操作一律视为被拒绝，也不能向用户提问 */
  callbacks: SkillHostName[]
  /** 用户可以在执行中补充消息（用 steer 发来） */
  userInput?: boolean
  host: HostState
  /** 编程技能的设置 */
  coding?: CodingSettings
  /** 界面自己用的标记（如这次运行属于哪个会话的哪条消息）：界面刷新后据此接回运行（见 listRuns） */
  tag?: string
}

/** 断开了连接、还没有接回的运行（见 listRuns） */
export interface DetachedRun {
  runId: string
  mode: RunRequest['mode']
  tag?: string
  /** 已经结束，等界面来取结果 */
  finished: boolean
}

/** 跨进程传递的事件与结果：技能只传 id，由界面换回技能对象 */
export type WireAgentEvent = Exclude<AgentEvent, { type: 'skills-loaded' }> | { type: 'skills-loaded', skills: string[] }
export type WireAgentResult = Omit<AgentResult, 'skills'> & { skills: string[] }

export function toWireEvent(event: AgentEvent): WireAgentEvent {
  return event.type === 'skills-loaded' ? { type: 'skills-loaded', skills: event.skills.map((skill) => skill.id) } : event
}

export function toWireResult(result: AgentResult): WireAgentResult {
  return { ...result, skills: result.skills.map((skill) => skill.id) }
}

/** 按 id 找回技能对象（保持 id 的顺序，找不到的忽略） */
function skillsOf(ids: string[], skills: readonly Skill[]): Skill[] {
  return ids.flatMap((id) => skills.filter((skill) => skill.id === id).slice(0, 1))
}

export function fromWireEvent(event: WireAgentEvent, skills: readonly Skill[]): AgentEvent {
  return event.type === 'skills-loaded' ? { type: 'skills-loaded', skills: skillsOf(event.skills, skills) } : event
}

export function fromWireResult(result: WireAgentResult, skills: readonly Skill[]): AgentResult {
  return { ...result, skills: skillsOf(result.skills, skills) }
}

/** Agent 进程提供给界面的函数 */
export interface AgentServerFunctions {
  /**
   * 连接后先确认协议版本。clientId 标识界面（如窗口），界面刷新后不变：
   * listRuns 只列出同一个界面断开前开始的运行
   */
  hello: (clientId?: string) => { protocol: number }
  runAgent: (request: RunRequest) => Promise<WireAgentResult | null>
  /**
   * 接回断开连接前开始的运行：补发序号在 afterSeq 之后的事件，之后的事件与回调都交给这个连接，返回运行的结果。
   * 运行已经结束时直接返回结果；运行不在了（结束太久，或 Agent 进程重启过）时出错
   */
  attachRun: (runId: string, afterSeq: number) => Promise<WireAgentResult | null>
  /** 这个界面断开连接后还没有接回的运行 */
  listRuns: () => DetachedRun[]
  /** 打断一次运行（界面的 AbortSignal） */
  cancel: (runId: string) => void
  /** 用户在执行中补充的消息（见 AgentRunOptions.userInput）；运行已经结束时忽略 */
  steer: (runId: string, input: UserInput) => void
  /** 宿主调用中的回调，如转录的进度（见 remote/host.ts） */
  hostCallback: (callId: string, key: string, args: unknown[]) => void
  /** 按界面保存的配置连接、断开 MCP 服务器，返回当前的状态（之后的变化由 mcpStatus 报告） */
  configureMcp: (servers: McpServers) => McpServerStatus[]
  /** 重新连接一个 MCP 服务器 */
  reconnectMcp: (name: string) => void
  /** 检查编程工具：command 为设置中的路径，省略时按 PATH 查找 */
  codingStatus: (command?: string) => Promise<CodingAgentStatus>
  /** 用户授权的文件夹（告诉本机运行的 MCP 服务器，见 MCP 的 Roots）；连接后先发一次，有变化时再发 */
  setMcpRoots: (roots: NamedFolder[]) => void
}

/** 界面提供给 Agent 进程的函数 */
export interface AgentClientFunctions {
  /** 调用宿主的异步方法 */
  host: (callId: string, namespace: string, method: string, args: unknown[]) => Promise<unknown>
  /** 调用宿主不需要结果的同步方法（如记录文件操作、显示屏幕标注） */
  hostEvent: (namespace: string, method: string, args: unknown[]) => void
  /** 宿主调用的 AbortSignal 触发了 */
  abortHost: (callId: string) => void
  /** 请求授权、向用户提问（界面断开时，重新连接后再问一次） */
  skillHost: (runId: string, name: 'requestPermission' | 'askUser', args: unknown[]) => Promise<unknown>
  /** 附加图片与音频、更新进度；seq 与 event 的共用一个序列 */
  skillHostEvent: (runId: string, seq: number, name: SkillHostEventName, args: unknown[]) => void
  /** 这次运行的背景信息（如相关的记忆） */
  background: (runId: string) => Promise<string>
  /** 运行的进度；seq 从 1 开始递增，接回运行时界面告诉 Agent 进程收到了哪里（见 attachRun） */
  event: (runId: string, seq: number, event: WireAgentEvent) => void
  /** 模型调用的用量，由界面统计 */
  usage: (source: ModelUsageSource, usage: unknown) => void
  /** MCP 服务器的状态有变化（连接成功、断开、工具列表更新等） */
  mcpStatus: (statuses: McpServerStatus[]) => void
}

/**
 * 宿主调用的参数中不能直接传的：回调（如转录的进度）与 AbortSignal，换成这两种标记（只处理参数本身与参数对象的一层属性）。
 * 界面调用回调时发回 hostCallback，AbortSignal 触发时 Agent 进程发送 abortHost
 */
export const CALLBACK_MARKER = '$callback'
export const SIGNAL_MARKER = '$signal'

/** 不需要等待结果的调用（birpc 的 eventNames） */
export const SERVER_EVENTS = ['cancel', 'steer', 'hostCallback', 'reconnectMcp', 'setMcpRoots'] as const satisfies readonly (keyof AgentServerFunctions)[]
export const CLIENT_EVENTS = ['hostEvent', 'abortHost', 'skillHostEvent', 'event', 'usage', 'mcpStatus'] as const satisfies readonly (keyof AgentClientFunctions)[]

// ===== 消息的编码 =====
// JSON 之外还要传：二进制数据（如截取的音频）、错误（保留错误信息）、参数列表中的 undefined（不能变成 null，否则默认参数不生效）

const BYTES = '$bytes'
const ERROR = '$error'
const UNDEFINED = '$undefined'

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function encodeMessage(data: unknown): string {
  return JSON.stringify(data, function (this: unknown, _key, value: unknown) {
    if (value === undefined && Array.isArray(this)) return { [UNDEFINED]: 1 }
    if (value instanceof Uint8Array) return { [BYTES]: toBase64(value) }
    if (value instanceof Error) return { [ERROR]: { name: value.name, message: value.message } }
    return value
  })
}

export function decodeMessage(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    const record = value as Record<string, unknown>
    if (typeof record[BYTES] === 'string') return fromBase64(record[BYTES])
    if (record[UNDEFINED] === 1) return undefined
    const error = record[ERROR] as { name?: string, message?: string } | undefined
    if (error && typeof error === 'object') return Object.assign(new Error(error.message ?? ''), { name: error.name ?? 'Error' })
    return value
  })
}
