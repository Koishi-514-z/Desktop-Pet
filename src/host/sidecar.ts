import type { RemoteAgent } from '@/host/remote'
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from '@/composables/desktop'
import { agentHost } from '@/host'
import { connectRemoteAgent } from '@/host/remote'
import { recordLanguageUsage } from '@/utils/usage-tracking'

/**
 * Agent 进程（sidecar）：桌面应用启动时由 Rust 端启动（见 src-tauri/src/sidecar.rs），
 * 只监听本机的一个端口，连接时要带上启动时生成的 token。界面通过 WebSocket 连接它。
 *
 * 开发时可以在控制台执行 localStorage.setItem('debug/agent-runtime', 'local') 让 Agent 在界面中运行，便于调试。
 */

/** Rust 端报告的 Agent 进程状态 */
type SidecarStatus =
  | { state: 'starting' }
  | { state: 'ready', port: number, token: string }
  | { state: 'stopped', error?: string }

/** Agent 进程还在启动时最多等多久（开发时 Rust 端要等 Agent 进程构建完） */
const STARTUP_WAIT = 10_000
const CONNECT_TIMEOUT = 5_000

let current: RemoteAgent | null = null
let connecting: Promise<RemoteAgent | null> | null = null
/** 上一次没有连上的原因：同样的原因只提示一次 */
let lastFailure = ''

/** 连接 Agent 进程；不在桌面应用中，或者没有连上时返回 null（由界面运行 Agent） */
export function sidecarAgent(): Promise<RemoteAgent | null> {
  if (!isTauri || localStorage.getItem('debug/agent-runtime') === 'local') return Promise.resolve(null)
  if (current && !current.closed) return Promise.resolve(current)
  connecting ??= connect()
    .catch((error: unknown) => {
      fail(error instanceof Error ? error.message : String(error))
      return null
    })
    .finally(() => {
      connecting = null
    })
  return connecting
}

function fail(reason: string) {
  if (reason !== lastFailure) console.warn('[agent] 没有连上 Agent 进程，在界面中运行 Agent：', reason)
  lastFailure = reason
}

async function waitForSidecar(): Promise<SidecarStatus> {
  const deadline = Date.now() + STARTUP_WAIT
  for (;;) {
    const status = await invoke<SidecarStatus>('agent_sidecar_status')
    if (status.state !== 'starting' || Date.now() > deadline) return status
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

function open(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const timer = setTimeout(() => {
      socket.close()
      reject(new Error('连接 Agent 进程超时'))
    }, CONNECT_TIMEOUT)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve(socket)
    }, { once: true })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('无法连接 Agent 进程'))
    }, { once: true })
  })
}

async function connect(): Promise<RemoteAgent | null> {
  const status = await waitForSidecar()
  if (status.state !== 'ready') {
    fail(status.state === 'starting' ? 'Agent 进程还在启动' : status.error || 'Agent 进程没有运行')
    return null
  }

  const socket = await open(`ws://127.0.0.1:${status.port}/?token=${encodeURIComponent(status.token)}`)
  const handlers = new Set<(message: string) => void>()
  socket.addEventListener('message', (event: MessageEvent<string>) => {
    for (const handler of handlers) handler(event.data)
  })
  let agent: RemoteAgent
  try {
    agent = await connectRemoteAgent(
      { post: (message) => socket.send(message), on: (handler) => handlers.add(handler), off: (handler) => handlers.delete(handler) },
      { host: agentHost, onUsage: recordLanguageUsage },
    )
  }
  catch (error) {
    socket.close()
    throw error
  }
  socket.addEventListener('close', () => {
    // Agent 进程退出（或开发时重新构建后重启）：进行中的运行以出错结束，下一次运行时重新连接
    agent.close(new Error('与 Agent 进程的连接断开了'))
    if (current === agent) current = null
  })
  current = agent
  lastFailure = ''
  console.info('[agent] 已连接 Agent 进程，Agent 在 Agent 进程中运行')
  return agent
}
