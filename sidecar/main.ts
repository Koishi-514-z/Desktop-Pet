import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { RawData } from 'ws'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { PROTOCOL_VERSION } from '@/agent/remote/protocol'
import { AgentRuns } from '@/agent/remote/runs'
import { serveAgent } from '@/agent/remote/server'
import { builtinSkills, internalSkills } from '@/agent/skills'
import { createLanguageModel } from '@/utils/language-models'
import { CodingService, openCodeLauncher } from './coding/service'
import { detectOpenCode } from './coding/opencode'
import { codingSettingsFor, createCodingSkill } from './coding/skill'
import { McpHub } from './mcp/hub'
import { closeAllProcesses } from './process'
import { installProxy, proxyEnv } from './proxy'
import { createLocalWebHost, extractPage } from './web'

/**
 * Agent 进程（sidecar）的入口：由桌面应用启动（见 src-tauri/src/sidecar.rs），界面通过 WebSocket 连接。
 *
 * - 只监听 127.0.0.1 上的一个空闲端口，连接时要带上这次启动生成的 token（只告诉了桌面应用）
 * - 就绪后在标准输出打印一行 `AGENT_READY {"port":…,"token":…}`，之后每隔几秒打印一行 `AGENT_ALIVE`（心跳），
 *   其他输出都是日志。事件循环卡住时心跳就停了，桌面应用会强制结束并重启这个进程
 * - 标准输入关闭（桌面应用退出）时退出，退出前结束启动的 MCP 服务器、编程工具与其他子进程。
 *   全部结束后退出码为 0；否则（没有按时结束，或者崩溃）不是 0，桌面应用会结束留下的子进程
 * - 运行属于 Agent 进程：界面断开（刷新、WebView 崩溃）后继续，重新连接后接回（见 src/agent/remote/runs.ts）
 */

/** 一条消息的上限：图片、音频以 base64 传输 */
const MAX_PAYLOAD = 512 * 1024 * 1024
/** 退出前等待 MCP 服务器与其他子进程结束的时间（桌面应用等 3 秒后强制结束，见 src-tauri/src/sidecar.rs） */
const SHUTDOWN_TIMEOUT = 2_500
/** 心跳的间隔（桌面应用 60 秒没有收到就认为卡死了，见 src-tauri/src/sidecar.rs） */
const HEARTBEAT_INTERVAL = 5_000

const token = randomBytes(32).toString('base64url')

/** MCP 服务器：所有连接（如界面刷新后的新连接）共用，服务器进程不会重复启动 */
const mcp = new McpHub({
  clientInfo: { name: 'desktop-pet', version: __APP_VERSION__ },
  // 本机运行的服务器读不到系统代理，启动时交给它
  env: () => proxyEnv(),
})

/** 编程任务（OpenCode）：所有连接共用，界面刷新后之前的任务还能继续 */
const coding = new CodingService({
  clientInfo: { name: 'desktop-pet', version: __APP_VERSION__ },
  // 编程工具运行的命令（如安装依赖）读不到系统代理，启动时交给它
  launch: openCodeLauncher(() => proxyEnv()),
})

/** 所有连接共用的运行：界面断开后继续，界面重新连接后接回 */
const runs = new AgentRuns()

function authorized(request: IncomingMessage): boolean {
  const given = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('token') ?? ''
  const expected = Buffer.from(token)
  const actual = Buffer.from(given)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data as ArrayBuffer).toString('utf8')
}

async function main() {
  await installProxy()

  const server = createServer((_request, response) => {
    response.writeHead(404).end()
  })
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD })

  server.on('upgrade', (request, socket, head) => {
    if (!authorized(request)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws, request))
  })

  sockets.on('connection', (ws) => {
    const handlers = new Set<(message: string) => void>()
    ws.on('message', (data) => {
      const text = textOf(data)
      for (const handler of handlers) handler(text)
    })
    const connection = serveAgent(
      {
        post: (message) => {
          if (ws.readyState === ws.OPEN) ws.send(message)
        },
        on: (handler) => handlers.add(handler),
        off: (handler) => handlers.delete(handler),
      },
      {
        skills: [...builtinSkills, ...internalSkills],
        createModel: (spec, onUsage) => createLanguageModel(spec, { onUsage }),
        mcp,
        runs,
        // 网页搜索与读取网页在这里直接完成，不经过界面
        localHost: (state) => ({ web: createLocalWebHost(state.web, { extract: extractPage }) }),
        // 编程工具使用界面设置的模型（默认是这次运行的执行模型）
        runSkills: (request) => [createCodingSkill(coding, codingSettingsFor(request))],
        codingStatus: detectOpenCode,
      },
    )
    console.info('[agent] 界面已连接')
    ws.on('close', () => {
      console.info('[agent] 界面断开了连接')
      connection.close()
    })
    ws.on('error', (error) => console.warn('[agent] 连接出错：', error))
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  process.stdout.write(`AGENT_READY ${JSON.stringify({ port, token, protocol: PROTOCOL_VERSION, pid: process.pid, heartbeat: true })}\n`)
  heartbeat = setInterval(() => process.stdout.write('AGENT_ALIVE\n'), HEARTBEAT_INTERVAL)
}

let heartbeat: ReturnType<typeof setInterval> | undefined
let exiting = false

/** 退出：先断开 MCP 服务器、结束编程工具与其他子进程，最多等一会儿 */
function shutdown() {
  if (exiting) return
  exiting = true
  clearInterval(heartbeat)
  // 没有按时结束：退出码不为 0，由桌面应用结束留下的子进程
  setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT).unref()
  void Promise.allSettled([mcp.close(), coding.close(), closeAllProcesses()]).finally(() => process.exit(0))
}

// 桌面应用退出（或崩溃）时标准输入关闭，Agent 进程随之退出
process.stdin.on('end', shutdown)
process.stdin.on('error', shutdown)
process.stdin.resume()
// 桌面应用崩溃后输出没有人读，写入会出错：不能因此崩溃，还要结束启动的子进程
process.stdout.on('error', () => {})
process.stderr.on('error', () => {})

process.on('unhandledRejection', (reason) => {
  console.error('[agent] 未处理的错误：', reason)
})

main().catch((error: unknown) => {
  console.error('[agent] 启动失败：', error)
  process.exit(1)
})
