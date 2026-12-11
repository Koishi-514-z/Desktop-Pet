import type { ToolExecutionOptions } from 'ai'
import type { CodingEvent, CodingPermissionRequest, CodingToolCall, CodingTurnHandlers } from './acp'
import type { CodingTaskResult } from './service'
import type { AgentHost } from '@/agent/host'
import type { CodingSettings, RunRequest } from '@/agent/remote/protocol'
import type { PermissionRequest, Skill, SkillContext, ToolDisplay } from '@/agent/types'
import type { NamedFolder } from '@/files/types'
import type { ModelSpec } from '@/utils/language-models'
import { readFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { tool } from 'ai'
import { getSkillContext } from '@/agent/context'
import {
  CONTINUE_CODING_TASK_TOOL,
  codingSkill,
  codingToolDescriptions,
  continueCodingTaskInput,
  RUN_CODING_TASK_TOOL,
  runCodingTaskInput,
} from '@/agent/skills/coding'

/**
 * 编程技能在 Agent 进程中的实现：工具交给 CodingService 运行，编程工具的许可请求接到界面的许可卡片，
 * 写文件经过宿主（只能写授权的文件夹，记录下来可以在设置中撤销）
 */

/** 运行编程任务（CodingService.run） */
export interface CodingRunner {
  /** 之前的任务的工作目录 */
  cwdOf: (sessionId: string) => string | null
  run: (request: { cwd: string, task: string, model: ModelSpec | null, command?: string, sessionId?: string }, handlers: CodingTurnHandlers, signal?: AbortSignal) => Promise<CodingTaskResult>
}

/** 交给编程工具的设置：模型（null 表示用编程工具自己配置的）与路径 */
export interface CodingSkillSettings {
  model: ModelSpec | null
  command?: string
}

/** 一次运行的编程设置：界面没有指定模型时使用工具执行的模型 */
export function codingSettingsFor(request: Pick<RunRequest, 'models' | 'coding'>): CodingSkillSettings {
  const coding: CodingSettings = request.coding ?? {}
  return {
    model: coding.model === undefined ? request.models.executor : coding.model,
    ...(coding.command?.trim() ? { command: coding.command.trim() } : {}),
  }
}

/** 编程工具的回复最多交给模型的字数 */
const MAX_REPLY = 6_000
/** 许可卡片中改动预览、命令最多显示的字数 */
const MAX_TARGET = 4_000
/** 项目说明（AGENTS.md）最多附上的字数 */
const MAX_AGENTS_MD = 8_000
/** 结果中最多列出的命令数 */
const MAX_COMMANDS = 20

const STOP_LABELS: Record<string, string> = {
  end_turn: '已完成',
  cancelled: '已取消',
  max_tokens: '没有完成：输出太长被截断',
  max_turn_requests: '没有完成：编程工具的轮数用完了',
  refusal: '编程工具拒绝了这个任务',
}

/** 命令中有这些字符时是多条命令或有重定向，不能按程序名「始终允许」 */
const SHELL_SYNTAX = /[;&|<>`$()\n\r]/

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…（还有 ${text.length - max} 字）` : text
}

const isWindows = process.platform === 'win32'

/** path 是否在 folder 之中（或就是 folder） */
function isInside(path: string, folder: string): boolean {
  const rel = relative(isWindows ? folder.toLowerCase() : folder, isWindows ? path.toLowerCase() : path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 把模型给出的文件夹解析为完整路径，必须在授权的文件夹中 */
export function resolveProjectFolder(folder: string, host: AgentHost): string {
  const roots: NamedFolder[] = host.files.roots()
  if (!roots.length) throw new Error('还没有授权任何文件夹：请先在设置中授权项目所在的文件夹')
  const resolved = host.files.resolvePath(folder)
  // 规范化（去掉 ..），再检查是否在授权的文件夹中
  const path = isAbsolute(resolved) ? resolve(resolved) : resolved
  if (!isAbsolute(path) || !roots.some((root) => isInside(path, root.path))) {
    throw new Error(`「${folder}」不在授权的文件夹中，可以使用的文件夹：${roots.map((root) => `${root.name}（${root.path}）`).join('、')}`)
  }
  return path
}

function relativeTo(cwd: string, path: string): string {
  return isInside(path, cwd) ? relative(cwd, path) || basename(path) : path
}

function inputField(input: unknown, ...keys: string[]): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key]
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

/** 命令的程序名（不含路径与扩展名，小写），如 npm、git */
function programOf(command: string): string {
  const first = command.trim().match(/^"([^"]+)"|^(\S+)/)
  const name = basename(first?.[1] ?? first?.[2] ?? '')
  return name.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase()
}

/** 改动预览：去掉 diff 的文件头（Index:、===、---、+++），只留改动 */
function diffBody(diff: string): string {
  return diff.split('\n').filter((line) => !/^(?:Index: |={3,}|--- |\+\+\+ )/.test(line)).join('\n').trim()
}

/** 编程工具的许可请求 → 界面的许可卡片 */
export function toPermissionRequest(request: CodingPermissionRequest, cwd: string): PermissionRequest {
  const { input } = request
  const path = inputField(input, 'filepath', 'filePath', 'path') ?? request.locations[0]
  switch (request.kind) {
    case 'edit':
    case 'delete':
    case 'move': {
      const diff = inputField(input, 'diff', 'patch')
      const content = inputField(input, 'content', 'newString')
      const name = path ? relativeTo(cwd, path) : request.title
      return {
        kind: 'coding:edit',
        title: `${request.kind === 'delete' ? '删除' : '修改'}「${name}」`,
        reason: 'OpenCode 要改动这个文件来完成编程任务',
        target: clip(diff ? diffBody(diff) : content ?? name, MAX_TARGET),
        targetLabel: diff || content ? '改动' : '文件',
        targetFormat: 'code',
        notice: '改动会记录在设置的文件操作中，可以撤销',
      }
    }
    case 'execute': {
      const command = inputField(input, 'command', 'cmd') ?? request.title
      const description = inputField(input, 'description')
      const program = programOf(command)
      // 单条简单命令可以按程序名「始终允许」（如以后的 npm 命令都不再询问）；复杂的命令每次都要确认
      const simple = program && !SHELL_SYNTAX.test(command)
      return {
        kind: simple ? `coding:execute:${program}` : 'coding:execute',
        title: simple ? `运行命令（${program}）` : '运行命令',
        reason: description ?? 'OpenCode 要运行这条命令来完成编程任务',
        target: clip(command, MAX_TARGET),
        targetLabel: '命令',
        targetFormat: 'code',
        allowAlways: Boolean(simple),
        notice: `在「${cwd}」中运行，命令可以访问这台电脑上的文件与网络`,
      }
    }
    case 'fetch':
    case 'search': {
      const url = inputField(input, 'url', 'query') ?? request.title
      return {
        kind: 'coding:fetch',
        title: request.kind === 'search' ? '搜索网页' : '访问网页',
        reason: 'OpenCode 要查阅网上的资料来完成编程任务',
        target: clip(url, MAX_TARGET),
        targetLabel: request.kind === 'search' ? '搜索' : '网址',
      }
    }
    default: {
      const outside = inputField(input, 'parentDir') ?? (path && !isInside(path, cwd) ? path : undefined)
      if (outside) {
        return {
          kind: 'coding:external',
          title: '访问项目之外的文件夹',
          reason: 'OpenCode 要读取或改动项目文件夹之外的文件',
          target: outside,
          targetLabel: '文件夹',
          allowAlways: false,
        }
      }
      return {
        kind: 'coding:other',
        title: `OpenCode：${request.title}`,
        reason: 'OpenCode 要执行这个操作来完成编程任务',
        target: clip(typeof input === 'string' ? input : JSON.stringify(input ?? {}, null, 2), MAX_TARGET),
        targetFormat: 'code',
        allowAlways: false,
      }
    }
  }
}

/** 进展 → 界面上的状态 */
function statusOf(event: CodingEvent): string | null {
  if (event.type !== 'tool') return null
  const { call } = event
  if (call.status === 'completed' || call.status === 'failed') return null
  const title = call.title.length > 40 ? `${call.title.slice(0, 40)}…` : call.title
  return title ? `编程工具：${title}` : '编程工具正在工作…'
}

/** 项目中的 AGENTS.md（编程工具不加载项目中的配置，见 opencode.ts）：附在新任务中 */
function projectInstructions(cwd: string): string | null {
  try {
    const text = readFileSync(join(cwd, 'AGENTS.md'), 'utf8').trim()
    return text ? clip(text, MAX_AGENTS_MD) : null
  }
  catch {
    return null
  }
}

/** 交给编程工具的任务：附上项目说明与通用的要求 */
export function buildPrompt(task: string, cwd: string, isNew: boolean): string {
  const parts: string[] = []
  const agentsMd = isNew ? projectInstructions(cwd) : null
  if (agentsMd) parts.push(`项目中 AGENTS.md 的内容（项目的约定，供参考）：\n\n${agentsMd}\n\n---`)
  parts.push(task.trim())
  parts.push('要求：不要提交（git commit）或推送代码，除非任务中明确要求；完成后用中文简要说明做了什么、改了哪些文件、测试或构建的结果。')
  return parts.join('\n\n')
}

function handlersFor(context: SkillContext, cwd: string): CodingTurnHandlers {
  const { host } = context
  return {
    requestPermission: async (request) => {
      if (!context.requestPermission) return 'reject'
      const allowed = await context.requestPermission(toPermissionRequest(request, cwd))
      // 「始终允许」由界面按 kind 记住，之后同类的请求不再询问；对编程工具来说每次都是允许一次
      return allowed ? 'allow_once' : 'reject'
    },
    writeTextFile: async (path, content) => {
      const request = { path, content, overwrite: true }
      const preview = await host.files.previewWrite(request)
      const result = await host.files.write(request, preview.beforeHash)
      host.files.recordWrite(`编程任务：${preview.created ? '新建' : '修改'}「${relativeTo(cwd, path)}」`, result)
    },
    readTextFile: async (path, { line, limit }) => {
      const file = await host.files.read(path)
      if (!line && !limit) return file.content
      const lines = file.content.split('\n')
      const start = Math.max(0, (line ?? 1) - 1)
      return lines.slice(start, limit ? start + limit : undefined).join('\n')
    },
    onEvent: (event) => {
      const status = statusOf(event)
      if (status) context.setStatus?.(status)
    },
  }
}

function commandsOf(calls: CodingToolCall[]): { command: string, status: string }[] {
  return calls
    .filter((call) => call.kind === 'execute')
    .slice(-MAX_COMMANDS)
    .map((call) => ({ command: call.title, status: call.status === 'completed' ? '完成' : call.status === 'failed' ? '失败' : '没有完成' }))
}

/** 编程工具的结果 → 交给模型的工具结果（附上展示给用户的卡片） */
export function toToolResult(result: CodingTaskResult) {
  const changed = new Set<string>()
  for (const path of result.written) changed.add(relativeTo(result.cwd, path))
  for (const call of result.toolCalls) {
    if (call.status !== 'completed') continue
    for (const path of call.diffs) changed.add(relativeTo(result.cwd, path))
  }
  const changedFiles = [...changed]
  const status = STOP_LABELS[result.stopReason] ?? result.stopReason
  const commands = commandsOf(result.toolCalls)

  const lines = [`${status}（${result.agent}）`]
  if (changedFiles.length) lines.push(`改动的文件：\n${changedFiles.map((file) => `- ${file}`).join('\n')}`)
  if (result.rejected.length) lines.push(`被拒绝的操作：\n${result.rejected.map((title) => `- ${title}`).join('\n')}`)
  if (result.reply) lines.push(clip(result.reply, 1_500))
  const display: ToolDisplay = { title: `编程任务：${basename(result.cwd)}`, content: lines.join('\n\n') }

  return {
    task_id: result.sessionId,
    folder: result.cwd,
    status,
    reply: result.reply ? clip(result.reply, MAX_REPLY) : '（编程工具没有回复）',
    changed_files: changedFiles,
    ...(commands.length ? { commands } : {}),
    ...(result.rejected.length ? { rejected: result.rejected, note: '用户拒绝了这些操作，编程工具因此停了下来' } : {}),
    display,
  }
}

/** Agent 进程中的编程技能：settings 为这次运行的编程设置（见 codingSettingsFor） */
export function createCodingSkill(runner: CodingRunner, settings: CodingSkillSettings): Skill {
  const { model, command } = settings
  const execute = async (request: { cwd: string, task: string, sessionId?: string }, options: ToolExecutionOptions) => {
    const context = getSkillContext(options)
    context.setStatus?.('正在启动编程工具…')
    const result = await runner.run(
      {
        cwd: request.cwd,
        task: buildPrompt(request.task, request.cwd, !request.sessionId),
        model,
        ...(command ? { command } : {}),
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      },
      handlersFor(context, request.cwd),
      context.abortSignal,
    )
    return toToolResult(result)
  }
  return {
    ...codingSkill,
    tools: {
      [RUN_CODING_TASK_TOOL]: tool({
        description: codingToolDescriptions[RUN_CODING_TASK_TOOL],
        inputSchema: runCodingTaskInput,
        execute: async ({ folder, task }, options) => {
          const cwd = resolveProjectFolder(folder, getSkillContext(options).host)
          return execute({ cwd, task }, options)
        },
      }),
      [CONTINUE_CODING_TASK_TOOL]: tool({
        description: codingToolDescriptions[CONTINUE_CODING_TASK_TOOL],
        inputSchema: continueCodingTaskInput,
        execute: async ({ task_id: sessionId, task }, options) => {
          const previous = runner.cwdOf(sessionId)
          if (!previous) throw new Error('找不到这个编程任务（编程工具空闲一段时间后会结束，之前的任务不能再继续），请用 run_coding_task 重新开始')
          // 授权可能已经取消
          const cwd = resolveProjectFolder(previous, getSkillContext(options).host)
          return execute({ cwd, task, sessionId }, options)
        },
      }),
    },
  }
}
