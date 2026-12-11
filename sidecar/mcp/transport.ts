import type { Client } from '@modelcontextprotocol/client'
import type { McpServerConfig } from '@/mcp/config'
import { SSEClientTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { transportKind } from '@/mcp/config'
import { baseEnvironment, checkBatchArgs, isNotFound, killTree, readLines, waitFor } from '../process'

/** 与一个服务器的连接 */
export interface McpLink {
  client: Client
  /** 远程服务器的主机名；本机运行的服务器为 null */
  remote: string | null
  /** 断开连接：本机运行的服务器连同它启动的子进程一起结束 */
  close: () => Promise<void>
}

export interface ConnectServerOptions {
  /** 每次尝试连接都用一个新的客户端（连接失败后客户端不能再用） */
  createClient: () => Client
  /** 等待服务器响应初始化请求的时间 */
  timeout: number
  /** 本机运行的服务器的错误输出（逐行），连接失败时用来说明原因 */
  onLog: (line: string) => void
  /** 本机运行的服务器额外的环境变量（如代理），配置中的 env 优先 */
  env: () => Record<string, string>
}

export type ConnectServer = (config: McpServerConfig, options: ConnectServerOptions) => Promise<McpLink>

async function connectStdio(config: McpServerConfig, options: ConnectServerOptions): Promise<McpLink> {
  const params = {
    command: config.command!,
    args: config.args ?? [],
    ...(config.cwd ? { cwd: config.cwd } : {}),
    // 默认只继承 PATH 等少数环境变量（不把 API Key 之类的环境变量交给服务器），再加上代理与配置中的变量
    env: { ...baseEnvironment(), ...options.env(), ...config.env },
  }
  // Windows 上 npx 等命令是批处理文件，有些参数没法安全地传过去
  checkBatchArgs(params)
  const transport = new StdioClientTransport({ ...params, stderr: 'pipe' })
  if (transport.stderr) readLines(transport.stderr, options.onLog)

  const client = options.createClient()
  // 进程没能运行时（如 Windows 上找不到命令，cmd.exe 报错退出），SDK 只报告连接关闭，原因在 onerror 中
  let startError: unknown
  client.onerror = (error) => {
    startError ??= error
  }
  const close = async () => {
    const pid = transport.pid
    const closing = client.close()
    // 先关闭标准输入，等服务器自己退出；没有退出时（Windows 上）结束整个进程树，
    // 要赶在 SDK 只结束第一层进程之前（它会在 2 秒后结束）
    if (process.platform === 'win32' && pid && !(await waitFor(closing, 1_500))) await killTree(pid)
    await closing.catch(() => {})
  }
  try {
    await client.connect(transport, { timeout: options.timeout })
  }
  catch (error) {
    await close()
    throw isNotFound(startError) ? startError : error
  }
  client.onerror = undefined
  return { client, remote: null, close }
}

async function connectRemote(config: McpServerConfig, options: ConnectServerOptions): Promise<McpLink> {
  const url = new URL(config.url!)
  const headers = config.headers ?? {}
  // 经过全局的 fetch：Agent 进程为它设置了系统代理（见 sidecar/proxy.ts）
  const fetchWithProxy: typeof fetch = (input, init) => globalThis.fetch(input, init)
  const requestInit = { headers }

  const tryConnect = async (transport: StreamableHTTPClientTransport | SSEClientTransport): Promise<McpLink> => {
    const client = options.createClient()
    try {
      await client.connect(transport, { timeout: options.timeout })
    }
    catch (error) {
      await client.close().catch(() => {})
      throw error
    }
    return { client, remote: url.host, close: () => client.close().catch(() => {}) }
  }
  const sse = () => tryConnect(new SSEClientTransport(url, {
    requestInit,
    fetch: fetchWithProxy,
    // SSE 的长连接也要带上请求头（如 Authorization）
    eventSourceInit: { fetch: (input, init) => fetchWithProxy(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers).entries()), ...headers } }) },
  }))

  if (transportKind(config) === 'sse') return sse()
  try {
    return await tryConnect(new StreamableHTTPClientTransport(url, { requestInit, fetch: fetchWithProxy }))
  }
  catch (error) {
    // 明确写了 http 的不再尝试；否则可能是只支持旧版 SSE 的服务器
    if (config.type) throw error
    try {
      return await sse()
    }
    catch {
      throw error
    }
  }
}

/** 按配置连接服务器：本机运行的服务器由这里启动，远程服务器通过网络连接 */
export const connectServer: ConnectServer = (config, options) =>
  transportKind(config) === 'stdio' ? connectStdio(config, options) : connectRemote(config, options)
