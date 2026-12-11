import { execFile } from 'node:child_process'
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici'

/**
 * Agent 进程访问网络（调用模型）时使用系统代理。
 *
 * 界面里的请求由 WebView / Tauri 发出，会走系统代理；Node.js 的 fetch 不读系统代理，
 * 也不读 HTTP_PROXY 等环境变量。这里先看环境变量，没有设置时（Windows 上）读注册表里的“代理服务器”设置，
 * 定时重新读取，用户中途开关代理也能跟上。
 *
 * 不支持：自动配置脚本（PAC）、SOCKS 代理；macOS / Linux 的系统代理设置（只看环境变量）
 *
 * 本机运行的 MCP 服务器是单独的进程，同样读不到系统代理：启动时把读到的代理以环境变量的形式交给它（见 proxyEnv）
 */

export interface ProxySettings {
  httpProxy?: string
  httpsProxy?: string
  /** 不走代理的主机，逗号分隔（undici 的 NO_PROXY 格式） */
  noProxy?: string
}

const REFRESH_INTERVAL = 30_000
const INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
/** 本机地址一律不走代理 */
const ALWAYS_DIRECT = ['localhost', '127.0.0.1', '::1']

const ENV_PROXY_NAMES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']

/** 环境变量中设置了代理 */
export function hasEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  return ENV_PROXY_NAMES.some((name) => !!env[name])
}

function withScheme(address: string): string {
  return /^[a-z][\w+.-]*:\/\//i.test(address) ? address : `http://${address}`
}

/**
 * 解析注册表里的代理设置。ProxyServer 可以是所有协议共用的“主机:端口”，
 * 也可以按协议分别设置（http=主机:端口;https=主机:端口;socks=主机:端口）
 */
export function parseWindowsProxy(values: Record<string, string>): ProxySettings | null {
  if (Number(values.ProxyEnable ?? 0) === 0) return null
  const server = values.ProxyServer?.trim()
  if (!server) return null

  let httpProxy: string | undefined
  let httpsProxy: string | undefined
  if (server.includes('=')) {
    const byProtocol = new Map<string, string>()
    for (const part of server.split(';')) {
      const [protocol, address] = part.split('=', 2).map((item) => item.trim())
      if (protocol && address) byProtocol.set(protocol.toLowerCase(), address)
    }
    httpProxy = byProtocol.get('http')
    httpsProxy = byProtocol.get('https') ?? httpProxy
  }
  else {
    httpProxy = server
    httpsProxy = server
  }
  if (!httpProxy && !httpsProxy) return null

  // ProxyOverride：分号分隔，支持 *.example.com、127.* 与 <local>（不带点的主机名）。
  // undici 只认域名后缀：*.example.com 换成 .example.com，其余带通配符的写法忽略（本机地址总是直连）
  const noProxy = new Set(ALWAYS_DIRECT)
  for (const item of (values.ProxyOverride ?? '').split(';')) {
    const host = item.trim()
    if (!host || host === '<local>') continue
    if (host.startsWith('*.') && !host.slice(2).includes('*')) noProxy.add(host.slice(1))
    else if (!host.includes('*')) noProxy.add(host)
  }

  return {
    ...(httpProxy ? { httpProxy: withScheme(httpProxy) } : {}),
    ...(httpsProxy ? { httpsProxy: withScheme(httpsProxy) } : {}),
    noProxy: [...noProxy].join(','),
  }
}

/** 解析 reg query 的输出：每行“名称  类型  值” */
export function parseRegQuery(output: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+REG_\w+\s+(.*)$/.exec(line)
    if (match) values[match[1]!] = match[2]!.trim()
  }
  return values
}

function readWindowsProxy(): Promise<ProxySettings | null> {
  return new Promise((resolve) => {
    execFile('reg', ['query', INTERNET_SETTINGS], { windowsHide: true, timeout: 5_000 }, (error, stdout) => {
      if (error) {
        resolve(null)
        return
      }
      const values = parseRegQuery(stdout)
      if (values.AutoConfigURL && !values.ProxyServer) warnOnce('pac', '系统代理使用了自动配置脚本（PAC），Agent 进程不支持，将直接连接')
      if (/(^|;)\s*socks=/i.test(values.ProxyServer ?? '') && !/(^|;)\s*https?=/i.test(values.ProxyServer ?? '')) {
        warnOnce('socks', '系统代理只设置了 SOCKS 代理，Agent 进程不支持，将直接连接')
      }
      resolve(parseWindowsProxy(values))
    })
  })
}

/** 当前使用的系统代理（读注册表得到的；用环境变量中的代理时为 null） */
let systemProxy: ProxySettings | null = null

/**
 * 交给子进程（本机运行的 MCP 服务器）的代理环境变量：环境变量中设置了代理时原样传递，
 * 否则用读到的系统代理。很多程序（Node.js 的 undici、Python 的 requests / httpx）会读这些变量
 */
export function proxyEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (hasEnvProxy(env)) {
    return Object.fromEntries([...ENV_PROXY_NAMES, 'NO_PROXY', 'no_proxy'].flatMap((name) => (env[name] ? [[name, env[name]]] : [])))
  }
  if (!systemProxy) return {}
  const result: Record<string, string> = {}
  const pairs = [
    [['HTTP_PROXY', 'http_proxy'], systemProxy.httpProxy],
    [['HTTPS_PROXY', 'https_proxy'], systemProxy.httpsProxy],
    [['NO_PROXY', 'no_proxy'], systemProxy.noProxy],
  ] as const
  for (const [names, value] of pairs) {
    if (value) for (const name of names) result[name] = value
  }
  return result
}

const warned = new Set<string>()
function warnOnce(key: string, message: string) {
  if (warned.has(key)) return
  warned.add(key)
  console.warn(`[proxy] ${message}`)
}

/**
 * 让全局的 fetch 使用代理（AI SDK 用全局的 fetch 调用模型）。
 * 读到当前的设置后返回，返回值用来停止定时读取
 */
export async function installProxy(): Promise<() => void> {
  const nativeFetch = globalThis.fetch
  let dispatcher: EnvHttpProxyAgent | null = null
  let current = ''

  const apply = (settings: ProxySettings | null) => {
    const key = JSON.stringify(settings)
    if (key === current) return
    current = key
    systemProxy = settings
    const previous = dispatcher
    dispatcher = settings ? new EnvHttpProxyAgent(settings) : null
    // 进行中的请求用完再关
    void previous?.close().catch(() => {})
    console.info(settings ? `[proxy] 使用代理：${settings.httpsProxy ?? settings.httpProxy}` : '[proxy] 不使用代理')
  }

  globalThis.fetch = ((input, init) => {
    // AI SDK 发请求时传的都是网址；传入 Request 对象时（undici 不认 Node.js 自带的 Request）直接连接
    if (!dispatcher || !(typeof input === 'string' || input instanceof URL)) return nativeFetch(input, init)
    // undici 的 fetch 与 Node.js 自带的 fetch 是同一个实现（版本不同），请求与响应的接口相同
    return undiciFetch(input, { ...init as Parameters<typeof undiciFetch>[1], dispatcher }) as unknown as Promise<Response>
  }) as typeof fetch

  if (hasEnvProxy()) {
    // 环境变量由 EnvHttpProxyAgent 自己读取（包括 NO_PROXY）
    dispatcher = new EnvHttpProxyAgent()
    console.info('[proxy] 使用环境变量中的代理')
    return () => {}
  }
  if (process.platform !== 'win32') return () => {}

  const refresh = () => readWindowsProxy().then(apply, () => {})
  await refresh()
  const timer = setInterval(refresh, REFRESH_INTERVAL)
  timer.unref()
  return () => clearInterval(timer)
}
