import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { RawData } from 'ws'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { PROTOCOL_VERSION } from '@/agent/remote/protocol'
import { serveAgent } from '@/agent/remote/server'
import { builtinSkills } from '@/agent/skills'
import { createLanguageModel } from '@/utils/language-models'
import { installProxy } from './proxy'

/**
 * Agent 进程（sidecar）的入口：由桌面应用启动（见 src-tauri/src/sidecar.rs），界面通过 WebSocket 连接。
 *
 * - 只监听 127.0.0.1 上的一个空闲端口，连接时要带上这次启动生成的 token（只告诉了桌面应用）
 * - 就绪后在标准输出打印一行 `AGENT_READY {"port":…,"token":…}`，其他输出都是日志
 * - 标准输入关闭（桌面应用退出）时退出
 */

/** 一条消息的上限：图片、音频以 base64 传输 */
const MAX_PAYLOAD = 512 * 1024 * 1024

const token = randomBytes(32).toString('base64url')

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
        skills: builtinSkills,
        createModel: (spec, onUsage) => createLanguageModel(spec, { onUsage }),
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
  process.stdout.write(`AGENT_READY ${JSON.stringify({ port, token, protocol: PROTOCOL_VERSION, pid: process.pid })}\n`)
}

// 桌面应用退出（或崩溃）时标准输入关闭，Agent 进程随之退出
process.stdin.on('end', () => process.exit(0))
process.stdin.on('error', () => process.exit(0))
process.stdin.resume()

process.on('unhandledRejection', (reason) => {
  console.error('[agent] 未处理的错误：', reason)
})

main().catch((error: unknown) => {
  console.error('[agent] 启动失败：', error)
  process.exit(1)
})
