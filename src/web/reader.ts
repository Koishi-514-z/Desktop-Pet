import type { WebPage } from '@/web/types'

/**
 * 读取网页：校验网址、逐跳跟随重定向、识别字符集、截断正文。不引用 Tauri 或浏览器 API，界面与 Agent 进程共用：
 * 发请求与从 HTML 中提取正文（需要 DOM）由使用的一方提供（界面见 page.ts，Agent 进程见 sidecar/web.ts）
 */

// 网页正文默认最多保留的字数
const DEFAULT_MAX_CHARS = 16_000
// 网页的最大大小
const MAX_BYTES = 5 * 1024 * 1024
// 最多跟随的重定向次数
const MAX_REDIRECTS = 5

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'

/** IPv4 地址是否属于本机、局域网或保留地址 */
function isPrivateIPv4(host: string): boolean {
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a, b] = parts as [number, number, number, number]
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a >= 224
}

/** 是否为本机或局域网地址：读取网页时不允许访问，避免被网页内容诱导去访问内网服务 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host || host === 'localhost' || /\.(?:localhost|local|internal|lan|home|intranet)$/.test(host)) return true
  if (/^\d+(?:\.\d+){3}$/.test(host)) return isPrivateIPv4(host)
  // 纯数字或十六进制形式的 IPv4（如 http://2130706433/）
  if (/^(?:0x[0-9a-f]+|\d+)$/.test(host)) return true
  if (host.includes(':')) {
    // IPv6：本机、链路本地、唯一本地地址，以及映射的 IPv4 地址
    return host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:')
  }
  return false
}

/** 校验网址：只允许公网的 http / https 地址 */
export function checkUrl(input: string): URL {
  let url: URL
  try {
    url = new URL(input.trim())
  }
  catch {
    throw new Error(`无效的网址：${input}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`只能读取 http 或 https 网页：${input}`)
  if (isPrivateHost(url.hostname)) throw new Error(`不能读取本机或局域网的地址：${url.hostname}`)
  return url
}

/** 从响应头或网页的 <meta> 中找出字符集 */
export function detectCharset(contentType: string | null, head: Uint8Array): string {
  const fromHeader = contentType?.match(/charset=["']?([\w-]+)/i)?.[1]
  if (fromHeader) return fromHeader.toLowerCase()
  const ascii = new TextDecoder('latin1').decode(head.slice(0, 4096))
  const fromMeta = ascii.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1]
  return fromMeta?.toLowerCase() ?? 'utf-8'
}

export function decode(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes)
  }
  catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

/** 整理空白：合并连续的空格，最多保留一个空行 */
export function cleanText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v 　]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 从 HTML 中提取的正文 */
export type ExtractedPage = Omit<WebPage, 'truncated' | 'totalChars' | 'url'>

export interface PageReaderEnv {
  /**
   * 发请求：不要自动跟随重定向（3xx 原样返回，每一跳在这里重新校验网址，避免被重定向到内网地址）。
   * 做不到时（如浏览器中的 fetch）由它自己跟随
   */
  fetch: (url: string, init: RequestInit) => Promise<Response>
  /** 从 HTML 中提取正文 */
  extract: (html: string, url: string) => ExtractedPage
}

export type PageReader = (url: string, options?: { maxChars?: number, signal?: AbortSignal }) => Promise<WebPage>

const REQUEST_HEADERS = {
  'User-Agent': USER_AGENT,
  'Accept': 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
}

async function fetchFollowingRedirects(env: PageReaderEnv, url: URL, signal?: AbortSignal): Promise<{ response: Response, url: URL }> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await env.fetch(current.href, { headers: REQUEST_HEADERS, ...(signal ? { signal } : {}) })
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location) {
      current = checkUrl(new URL(location, current).href)
      continue
    }
    return { response, url: current }
  }
  throw new Error('网页重定向次数过多')
}

/** 读取网页并提取正文 */
export function createPageReader(env: PageReaderEnv): PageReader {
  return async (input, options = {}) => {
    const { response, url } = await fetchFollowingRedirects(env, checkUrl(input), options.signal)
    if (!response.ok) throw new Error(`网页打开失败（${response.status}）：${url.href}`)

    const contentType = response.headers.get('content-type')
    const length = Number(response.headers.get('content-length') ?? 0)
    if (length > MAX_BYTES) throw new Error('网页太大，无法读取')
    const isHtml = !contentType || /html|xml/i.test(contentType)
    if (!isHtml && !/^text\/|json/i.test(contentType)) {
      throw new Error(`暂不支持读取这种类型的内容（${contentType.split(';')[0]}）`)
    }

    const bytes = new Uint8Array(await response.arrayBuffer()).slice(0, MAX_BYTES)
    const raw = decode(bytes, detectCharset(contentType, bytes))
    const page = isHtml ? env.extract(raw, url.href) : { title: url.href, text: cleanText(raw) }
    if (!page.text) throw new Error('没有从网页中提取到文字（可能需要登录，或内容由脚本动态生成）')

    const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
    const totalChars = page.text.length
    return {
      ...page,
      url: url.href,
      text: totalChars > maxChars ? page.text.slice(0, maxChars) : page.text,
      truncated: totalChars > maxChars,
      totalChars,
    }
  }
}
