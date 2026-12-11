import type { RemoteAgent } from '@/host/remote'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { isTauri } from '@/composables/desktop'
import { agentHost } from '@/host'
import { connectRemoteAgent } from '@/host/remote'
import { useToolsStore } from '@/stores/tools'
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
/** 断开或没有连上后，隔多久重新连接（逐次加倍） */
const RETRY_MIN = 2_000
const RETRY_MAX = 30_000

type ConnectListener = (agent: RemoteAgent) => void | (() => void)

let current: RemoteAgent | null = null
let connecting: Promise<RemoteAgent | null> | null = null
/** 上一次没有连上的原因：同样的原因只提示一次 */
let lastFailure = ''
/** 连接上时要做的事（如把 MCP 配置发过去），以及断开时的清理 */
const listeners = new Map<ConnectListener, (() => void) | undefined>()
let keepConnected = false
let retryTimer: ReturnType<typeof setTimeout> | undefined
let retryDelay = RETRY_MIN

/** 是否使用 Agent 进程：桌面应用中，并且没有设置为在界面中运行 */
export function sidecarEnabled(): boolean {
  return isTauri && localStorage.getItem('debug/agent-runtime') !== 'local'
}

/** 连接 Agent 进程；不在桌面应用中，或者没有连上时返回 null（由界面运行 Agent） */
export function sidecarAgent(): Promise<RemoteAgent | null> {
  if (!sidecarEnabled()) return Promise.resolve(null)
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
  scheduleReconnect()
}

/**
 * 保持与 Agent 进程的连接：应用启动时连接，断开（如 Agent 进程重启）或没有连上时过一会儿重新连接。
 * MCP 服务器的状态要随时显示，不能等到下一次运行 Agent 时才连接
 */
export function keepSidecarConnected() {
  if (!sidecarEnabled()) return
  keepConnected = true
  void sidecarAgent()
}

function scheduleReconnect() {
  if (!keepConnected || retryTimer) return
  retryTimer = setTimeout(() => {
    retryTimer = undefined
    void sidecarAgent()
  }, retryDelay)
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX)
}

/**
 * 等下一次连上 Agent 进程（已经连接时立即返回）：运行中断开了连接时，用来接回运行。
 * 等了 timeout 还没有连上时返回 null；signal 触发时以它的原因结束
 */
export function nextSidecarConnection(timeout: number, signal?: AbortSignal): Promise<RemoteAgent | null> {
  if (current && !current.closed) return Promise.resolve(current)
  if (signal?.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (settle: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      stop()
      settle()
    }
    const onAbort = () => finish(() => reject(signal!.reason))
    const timer = setTimeout(() => finish(() => resolve(null)), timeout)
    signal?.addEventListener('abort', onAbort, { once: true })
    const stop = onSidecarConnect((agent) => {
      // 在 onSidecarConnect 返回之前也可能调用：之后再结束
      queueMicrotask(() => finish(() => resolve(agent)))
    })
    void sidecarAgent()
  })
}

/** 界面的标识：窗口的名称，刷新后不变（Agent 进程据此找回刷新前开始的运行） */
function clientId(): string {
  try {
    return `window:${getCurrentWindow().label}`
  }
  catch {
    return 'window:main'
  }
}

/**
 * 连接上 Agent 进程时调用（已经连接时立即调用）；listener 返回的函数在连接断开时调用。
 * 返回值用来取消
 */
export function onSidecarConnect(listener: ConnectListener): () => void {
  listeners.set(listener, undefined)
  if (current && !current.closed) notify(listener, current)
  return () => {
    listeners.get(listener)?.()
    listeners.delete(listener)
  }
}

function notify(listener: ConnectListener, agent: RemoteAgent) {
  try {
    listeners.set(listener, listener(agent) ?? undefined)
  }
  catch (error) {
    console.warn('[agent] 处理 Agent 进程的连接时出错：', error)
  }
}

function disconnected(agent: RemoteAgent) {
  if (current !== agent) return
  current = null
  for (const [listener, cleanup] of listeners) {
    listeners.set(listener, undefined)
    try {
      cleanup?.()
    }
    catch (error) {
      console.warn('[agent] 处理 Agent 进程的断开时出错：', error)
    }
  }
  scheduleReconnect()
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
      {
        host: agentHost,
        onUsage: recordLanguageUsage,
        clientId: clientId(),
        // 搜索服务由 Agent 进程直接调用（不受跨域限制，界面断开时也能继续）
        settings: () => ({ search: { ...useToolsStore().search } }),
      },
    )
  }
  catch (error) {
    socket.close()
    throw error
  }
  socket.addEventListener('close', () => {
    // 连接断开：进行中的运行还在 Agent 进程中继续，重新连接后接回（见 runner.ts）；
    // Agent 进程退出（或开发时重新构建后重启）时运行就没有了，接回时出错
    agent.close(new Error('与 Agent 进程的连接断开了'))
    disconnected(agent)
  })
  current = agent
  lastFailure = ''
  retryDelay = RETRY_MIN
  console.info('[agent] 已连接 Agent 进程，Agent 在 Agent 进程中运行')
  for (const listener of listeners.keys()) notify(listener, agent)
  return agent
}
