/**
 * MCP 服务器的配置与状态：界面与 Agent 进程共用。界面保存配置并发给 Agent 进程，
 * Agent 进程连接服务器（见 sidecar/mcp/），把连接状态与服务器提供的工具报告给界面。
 *
 * 配置的写法与 Claude Desktop、Cursor 等应用相同，可以直接粘贴：
 * { "mcpServers": { "名称": { "command": "npx", "args": ["-y", "…"] }, "远程": { "url": "https://…/mcp" } } }
 */

/** 一个 MCP 服务器的配置。没有列出的字段（如其他应用特有的设置）原样保留，但不使用 */
export interface McpServerConfig {
  /** 本机运行的服务器：启动命令（如 npx、uvx、python）与参数 */
  command?: string
  args?: string[]
  /** 启动时额外设置的环境变量（如 API Key） */
  env?: Record<string, string>
  /** 工作目录 */
  cwd?: string
  /** 远程服务器的地址 */
  url?: string
  /** 连接远程服务器时附带的请求头（如 Authorization） */
  headers?: Record<string, string>
  /** 连接方式：省略时按有没有 command / url 判断；远程服务器省略时先用 Streamable HTTP，不支持时再试旧版的 SSE */
  type?: 'stdio' | 'http' | 'streamable-http' | 'sse'
  /** 停用：保留配置但不连接 */
  disabled?: boolean
  /** 什么时候用这个服务器（写进技能目录，帮助意图识别）；省略时用服务器自己的说明与工具列表 */
  description?: string
  /** 不使用的工具（服务器中的工具名）：工具很多时只保留需要的，省 token，也不容易选错 */
  disabledTools?: string[]
  /** 主动交互时可以使用的工具（服务器中的工具名，只有服务器声明为只读的才有效）：主动交互时调用它们不再询问 */
  proactiveTools?: string[]
  /** 是否把「工具」页授权的文件夹告诉服务器（MCP 的 Roots，只用于本机运行的服务器），默认告诉 */
  roots?: boolean
}

/** 所有的 MCP 服务器：名称 → 配置 */
export type McpServers = Record<string, McpServerConfig>

export type McpTransportKind = 'stdio' | 'http' | 'sse'

/** 服务器的连接方式：本机运行（stdio），或通过网络连接（Streamable HTTP / SSE） */
export function transportKind(config: McpServerConfig): McpTransportKind {
  if (config.type === 'sse') return 'sse'
  if (config.type === 'http' || config.type === 'streamable-http') return 'http'
  if (config.type === 'stdio' || config.command) return 'stdio'
  return 'http'
}

/** 显示用：本机服务器的命令行，或远程服务器的地址 */
export function describeEndpoint(config: McpServerConfig): string {
  if (transportKind(config) === 'stdio') return [config.command ?? '', ...(config.args ?? [])].join(' ').trim()
  return config.url ?? ''
}

/** 一个工具的授权类型：用户在授权卡片上选择「始终允许」后，这个工具不再询问 */
export function mcpPermissionKind(server: string, tool: string): string {
  return `mcp:${server}:${tool}`
}

/** 改了需要重新连接的配置（说明、工具的筛选改了只需要更新技能） */
export function connectionKey(config: McpServerConfig): string {
  const { description: _, disabledTools: __, proactiveTools: ___, ...rest } = config
  return JSON.stringify(rest)
}

// ===== 解析与校验 =====

const MAX_NAME_LENGTH = 64
const TYPES = ['stdio', 'http', 'streamable-http', 'sse']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 环境变量、请求头：值可以写成数字或布尔值，统一换成字符串 */
function stringMap(value: unknown, where: string): Record<string, string> {
  if (!isRecord(value)) throw new Error(`${where}应该是一个对象，如 { "KEY": "值" }`)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') throw new Error(`${where}中的「${key}」应该是文字`)
    return [key, String(item)]
  }))
}

function stringList(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new Error(`${where}应该是工具名的列表，如 ["search", "read"]`)
  return [...new Set(value as string[])]
}

function optionalString(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${where}应该是文字`)
  return value
}

/** 校验一个服务器的配置；有问题时抛出说明哪里不对的错误 */
function parseServer(name: string, value: unknown): McpServerConfig {
  const where = `「${name}」`
  if (!isRecord(value)) throw new Error(`${where}的配置应该是一个对象`)
  const command = optionalString(value.command, `${where}的 command `)?.trim()
  const url = optionalString(value.url, `${where}的 url `)?.trim()
  const type = value.type
  if (type !== undefined && !TYPES.includes(type as string)) throw new Error(`${where}的 type 只能是 stdio、http 或 sse`)

  const config: McpServerConfig & Record<string, unknown> = { ...value }
  if (command !== undefined) config.command = command
  if (url !== undefined) config.url = url

  if (type === 'stdio' || (type === undefined && command)) {
    if (!command) throw new Error(`${where}需要 command：启动服务器的命令，如 npx、uvx`)
  }
  else {
    if (!url) throw new Error(`${where}需要 command（本机运行的服务器）或 url（远程服务器）`)
    let parsed: URL
    try {
      parsed = new URL(url)
    }
    catch {
      throw new Error(`${where}的 url 不是有效的网址：${url}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`${where}的 url 应该以 http:// 或 https:// 开头`)
  }

  if (value.args !== undefined) {
    if (!Array.isArray(value.args)) throw new Error(`${where}的 args 应该是一个列表，如 ["-y", "包名"]`)
    config.args = value.args.map((arg, index) => {
      if (typeof arg !== 'string' && typeof arg !== 'number') throw new Error(`${where}的 args 第 ${index + 1} 项应该是文字`)
      return String(arg)
    })
  }
  if (value.env !== undefined) config.env = stringMap(value.env, `${where}的 env `)
  if (value.headers !== undefined) config.headers = stringMap(value.headers, `${where}的 headers `)
  if (value.cwd !== undefined) config.cwd = optionalString(value.cwd, `${where}的 cwd `)
  if (value.description !== undefined) config.description = optionalString(value.description, `${where}的 description `)
  if (value.disabled !== undefined && typeof value.disabled !== 'boolean') throw new Error(`${where}的 disabled 应该是 true 或 false`)
  if (value.roots !== undefined && typeof value.roots !== 'boolean') throw new Error(`${where}的 roots 应该是 true 或 false`)
  if (value.disabledTools !== undefined) config.disabledTools = stringList(value.disabledTools, `${where}的 disabledTools `)
  if (value.proactiveTools !== undefined) config.proactiveTools = stringList(value.proactiveTools, `${where}的 proactiveTools `)
  return config
}

/**
 * 解析配置文本：{ "mcpServers": { 名称: 配置 } }，也接受 VS Code 的 { "servers": { … } } 与直接写 { 名称: 配置 }。
 * 格式不对时抛出说明哪里有问题的错误
 */
export function parseMcpServers(text: string): McpServers {
  if (!text.trim()) return {}
  let data: unknown
  try {
    data = JSON.parse(text)
  }
  catch (error) {
    throw new Error(`不是有效的 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(data)) throw new Error('配置应该是一个对象，如 { "mcpServers": { … } }')
  if ('command' in data || 'url' in data) throw new Error('缺少服务器的名称，请写成 { "mcpServers": { "名称": { "command": … } } }')

  const servers = isRecord(data.mcpServers) ? data.mcpServers : isRecord(data.servers) ? data.servers : data
  const result: McpServers = {}
  for (const [rawName, value] of Object.entries(servers)) {
    const name = rawName.trim()
    if (!name) throw new Error('服务器的名称不能为空')
    if (name.length > MAX_NAME_LENGTH) throw new Error(`服务器的名称太长（最多 ${MAX_NAME_LENGTH} 个字）：${name}`)
    if (name in result) throw new Error(`服务器的名称重复：${name}`)
    result[name] = parseServer(name, value)
  }
  return result
}

/** 编辑用的配置文本（与其他应用相同的 mcpServers 写法） */
export function formatMcpServers(servers: McpServers): string {
  return JSON.stringify({ mcpServers: servers }, null, 2)
}

// ===== 状态（由 Agent 进程报告） =====

/** connecting：正在连接；ready：已连接；failed：连接失败或断开了；disabled：已停用 */
export type McpServerState = 'connecting' | 'ready' | 'failed' | 'disabled'

/** 服务器提供的一个工具 */
export interface McpToolInfo {
  /** 交给模型的工具名：带着服务器的前缀，所有技能之间唯一 */
  name: string
  /** 服务器中的工具名 */
  mcpName: string
  title?: string
  description?: string
  /** 服务器声明这个工具只读取信息、不做修改 */
  readOnly?: boolean
  /** 用户停用了这个工具（不交给模型） */
  disabled?: boolean
  /** 主动交互时可以使用（只读、没有停用、用户选择了） */
  proactive?: boolean
}

export interface McpServerStatus {
  /** 配置中的名称 */
  name: string
  state: McpServerState
  /** 连接失败或断开的原因 */
  error?: string
  /** 服务器报告的名称与版本 */
  server?: { name: string, version: string }
  /** 对应的技能（连接成功、并且有启用的工具时才有）：意图识别与执行模块按这个技能使用服务器的工具 */
  skill?: { id: string, name: string, description: string }
  tools: McpToolInfo[]
}
