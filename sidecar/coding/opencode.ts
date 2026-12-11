import type { CodingAgentStatus } from '@/agent/remote/protocol'
import type { ModelSpec } from '@/utils/language-models'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { findExecutable, runCommand } from '../process'

/**
 * OpenCode（https://opencode.ai，MIT）：通过 `opencode acp` 以 ACP 协议运行。
 *
 * 启动时注入的配置（不改动用户自己的 OpenCode 配置文件）：
 * - 模型：使用桌宠中选择的模型（只启用这一个服务商，标题等也用它生成，代码不会发给其他服务）；
 *   不指定时使用用户在 OpenCode 中自己配置的模型
 * - 许可：改文件、运行命令、访问网络、访问工作目录之外都要先请求许可（OPENCODE_PERMISSION 在所有配置文件之后合并，不会被覆盖）
 * - 不加载项目中的配置（opencode.json、.opencode 目录中的插件会在加载时运行代码）、Claude Code 与其他应用的技能
 * - 不分享会话、不检查更新、不自动下载语言服务器
 */

/** 注入的服务商 id */
export const OPENCODE_PROVIDER = 'desktoppet'

/** 桌宠的模型协议对应的 AI SDK 包（OpenCode 运行时按需安装） */
const PROVIDER_PACKAGES: Record<string, string> = {
  // 桌宠的 openai 协议使用 Chat Completions（兼容第三方平台），对应 openai-compatible
  openai: '@ai-sdk/openai-compatible',
  anthropic: '@ai-sdk/anthropic',
  google: '@ai-sdk/google',
}

/** 需要许可的操作；其余（读取、搜索工作目录中的文件等）直接执行 */
export const OPENCODE_PERMISSION = {
  edit: 'ask',
  bash: 'ask',
  webfetch: 'ask',
  websearch: 'ask',
  external_directory: 'ask',
  doom_loop: 'ask',
  // OpenCode 自己向用户提问的工具：通过 ACP 运行时没有地方回答，有疑问时由它在回复中说明
  question: 'deny',
} as const

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  }
  catch {
    return false
  }
}

/**
 * 查找 OpenCode：command 为设置中的路径（或命令名），省略时按 PATH 查找 opencode。
 * npm 全局安装的是 .cmd 包装，改为直接运行它包装的原生程序（少一层 cmd.exe，参数也不受批处理文件的限制）
 */
export function resolveOpenCode(command?: string, env: Record<string, string | undefined> = process.env): string | null {
  const found = findExecutable(command?.trim() || 'opencode', { env })
  if (!found) return null
  if (/\.(?:cmd|bat)$/i.test(found)) {
    const native = join(dirname(found), 'node_modules', 'opencode-ai', 'bin', 'opencode.exe')
    if (isFile(native)) return native
  }
  return found
}

/** 按 PATH 查找 OpenCode */
export function findOpenCode(env: Record<string, string | undefined> = process.env): string | null {
  return resolveOpenCode(undefined, env)
}

/** 检查 OpenCode：找到程序，运行 --version 得到版本 */
export async function detectOpenCode(command?: string): Promise<CodingAgentStatus> {
  const path = resolveOpenCode(command)
  if (!path) {
    return {
      found: false,
      error: command?.trim()
        ? `找不到「${command.trim()}」，请检查路径`
        : '没有找到 OpenCode：请先安装（npm install -g opencode-ai），并确认可以在命令行中运行 opencode',
    }
  }
  try {
    const result = await runCommand(path, { args: ['--version'], env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)) })
    const version = result.stdout.match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0]
    if (result.code === 0 && version) return { found: true, path, version }
    const detail = result.timedOut ? '运行 --version 超时' : (result.stderr || result.stdout).trim().split('\n').slice(-3).join('\n')
    return { found: true, path, error: `无法运行：${detail || `退出码 ${result.code}`}` }
  }
  catch (error) {
    return { found: true, path, error: `无法运行：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** OpenCode 能不能使用这个模型（按协议） */
export function supportsModel(model: ModelSpec): boolean {
  return model.protocol in PROVIDER_PACKAGES
}

/** 注入给 OpenCode 的配置（OPENCODE_CONFIG_CONTENT） */
export function openCodeConfig(model: ModelSpec | null): Record<string, unknown> {
  const config: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
  }
  if (!model) return config
  const npm = PROVIDER_PACKAGES[model.protocol]
  if (!npm) throw new Error(`OpenCode 不能使用「${model.providerName}」的模型（协议 ${model.protocol}），请换用 OpenAI、Anthropic 或 Google 协议的模型`)
  const id = `${OPENCODE_PROVIDER}/${model.modelId}`
  return {
    ...config,
    provider: {
      [OPENCODE_PROVIDER]: {
        npm,
        name: model.providerName || 'Desktop Pet',
        options: { baseURL: model.baseUrl, apiKey: model.apiKey },
        models: { [model.modelId]: { name: model.modelId, tool_call: true } },
      },
    },
    model: id,
    small_model: id,
    enabled_providers: [OPENCODE_PROVIDER],
  }
}

/** 运行 OpenCode 的环境变量：在 base（通常是 Agent 进程的环境变量加上代理）上加上注入的配置 */
export function openCodeEnv(model: ModelSpec | null, base: Record<string, string>): Record<string, string> {
  return {
    ...base,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(openCodeConfig(model)),
    OPENCODE_PERMISSION: JSON.stringify(OPENCODE_PERMISSION),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  }
}

/** 启动参数 */
export function openCodeArgs(cwd: string): string[] {
  return ['acp', '--cwd', cwd]
}
