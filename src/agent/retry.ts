import { APICallError, RetryError } from 'ai'
import { errorMessage } from '@/agent/utils'

/**
 * 工具执行阶段的模型请求出错后的重试（参考 OpenCode 的 model-retry.ts）。按错误的类型决定能不能重试、等多久：
 * - 限流、服务繁忙、服务商出错、连接中断：间隔从 2 秒起翻倍，最长 10 秒，最多重试 4 次。服务商给出了 retry-after 时按它等，
 *   但要等 1 分钟以上就不等了：用户在等着回复，告诉他稍后再试更好；
 * - 连不上网络（域名解析失败、没有路由）：多半是网络正在切换（休眠唤醒、换 Wi-Fi、VPN 重连），1 分钟内一直重试，不占用上面的次数；
 * - 超时：每次本身就等了很久，只再试 1 次；
 * - 上下文超过了模型的上限：由执行模块精简上下文后重试（见 executor.ts），这里只负责识别；
 * - 其他（参数错误、认证失败、余额不足、证书错误等）：重试也没用，直接报错。
 *
 * 执行模块调用模型时关掉了 AI SDK 自带的重试（maxRetries: 0），所有的重试都在这里决定
 */

export type FailureKind =
  | 'rate-limit'
  | 'overloaded'
  | 'server'
  | 'network'
  | 'unreachable'
  | 'timeout'
  | 'context-overflow'
  | 'fatal'

export interface Failure {
  kind: FailureKind
  /** 服务商要求等待的时间（响应头中的 retry-after） */
  retryAfterMs?: number
}

/** 界面上显示的出错原因 */
export const FAILURE_LABELS: Record<FailureKind, string> = {
  'rate-limit': '服务商限流',
  'overloaded': '服务商繁忙',
  'server': '服务商出错',
  'network': '网络连接中断',
  'unreachable': '连不上网络',
  'timeout': '请求超时',
  'context-overflow': '上下文超过了模型的上限',
  'fatal': '请求失败',
}

/** 限流、服务繁忙、服务商出错、连接中断：最多重试的次数 */
export const MAX_RETRIES = 4
const BASE_DELAY = 2000
const MAX_DELAY = 10_000
/** 服务商要求等待的时间超过这么久就不等了 */
export const RETRY_AFTER_MAX = 60_000
/** 连不上网络时持续重试的时长，每次间隔最长 10 秒 */
export const UNREACHABLE_WINDOW = 60_000
/** 超时后最多重试的次数 */
export const MAX_TIMEOUT_RETRIES = 1

// 连不上网络：本机没有通往服务商的路（域名解析不了、没有路由或网卡）。连接被拒绝不算：对方有回应，是服务器的状态
const UNREACHABLE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN'])
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED'])
// 没有错误码时 fetch 的报错（Node.js：fetch failed、流读到一半断开时的 terminated；浏览器：Failed to fetch、Load failed、NetworkError）
const NETWORK_MESSAGES = /^(?:fetch failed|failed to fetch|terminated|load failed|networkerror\b.*|network error|socket hang up)$/i
// 证书校验失败：在信任的证书变化之前，重试也不会成功
const CERTIFICATE_FAILURE = /ERR_CERT_|ERR_TLS_CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|CERT_SIGNATURE_FAILURE|CERT_REVOKED|HOSTNAME_MISMATCH|UNKNOWN_CA|certificate verify failed|self[ -]signed certificate/i
// 余额或额度用完：有的服务商也返回 429，但等待不会恢复
const QUOTA_EXHAUSTED = /quota|insufficient|billing|balance|余额|欠费|额度/i
// 上下文超过了模型的上限（各家服务商的说法）
const CONTEXT_OVERFLOW = [
  /context[ _-]?length/i, // OpenAI 及兼容的服务：context_length_exceeded、maximum context length
  /context[ _-]?window/i,
  /prompt is too long/i, // Anthropic
  /input token count.*exceeds/i, // Google
  /input (?:is )?too long/i,
  /exceeded model token limit/i, // Moonshot
  /too many (?:input )?tokens/i,
  /range of input length/i, // 通义千问
  /上下文.{0,10}(?:过长|超|上限)/,
  /输入.{0,10}(?:过长|超过|超出)/,
]

export function isContextOverflow(text: string): boolean {
  return CONTEXT_OVERFLOW.some((pattern) => pattern.test(text))
}

/** 错误本身与它的 cause 链（Node.js 的 fetch 把真正的原因放在 cause 中） */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = []
  let current = error
  while (current != null && chain.length < 6 && !chain.includes(current)) {
    chain.push(current)
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined
  }
  return chain
}

function stringField(value: unknown, key: string): string {
  const field = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
  return typeof field === 'string' ? field : ''
}

/** 网络层面的错误：按错误码判断，没有错误码时看报错的文字 */
function classifyNetwork(error: unknown): Failure | undefined {
  const chain = causeChain(error)
  for (const item of chain) {
    const code = stringField(item, 'code')
    if (CERTIFICATE_FAILURE.test(`${code} ${stringField(item, 'message')}`)) return { kind: 'fatal' }
    if (UNREACHABLE_CODES.has(code)) return { kind: 'unreachable' }
    if (TIMEOUT_CODES.has(code) || stringField(item, 'name') === 'TimeoutError') return { kind: 'timeout' }
    if (NETWORK_CODES.has(code)) return { kind: 'network' }
  }
  if (chain.some((item) => item instanceof Error && NETWORK_MESSAGES.test(item.message.trim()))) return { kind: 'network' }
  return undefined
}

/** 响应头中的 retry-after-ms 或 retry-after（秒数或时间） */
function retryAfterOf(headers: Record<string, string> | undefined, now: number): number | undefined {
  if (!headers) return undefined
  const milliseconds = Number.parseFloat(headers['retry-after-ms'] ?? '')
  if (Number.isFinite(milliseconds) && milliseconds >= 0) return milliseconds
  const value = headers['retry-after']
  if (!value) return undefined
  const seconds = Number.parseFloat(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

function classifyApiError(error: APICallError, now: number): Failure {
  const status = error.statusCode
  // 没有收到响应：连接失败
  if (status === undefined) return classifyNetwork(error.cause) ?? { kind: error.isRetryable ? 'network' : 'fatal' }
  const text = `${error.message} ${error.responseBody ?? ''}`
  if (status === 413 || ((status === 400 || status === 422) && isContextOverflow(text))) return { kind: 'context-overflow' }
  const retryAfterMs = retryAfterOf(error.responseHeaders, now)
  const withRetryAfter = (kind: FailureKind): Failure => (retryAfterMs === undefined ? { kind } : { kind, retryAfterMs })
  if (status === 429) return QUOTA_EXHAUSTED.test(text) ? { kind: 'fatal' } : withRetryAfter('rate-limit')
  if (status === 503 || status === 529) return withRetryAfter('overloaded')
  if (status === 408 || status === 504) return { kind: 'timeout' }
  if (status >= 500 || status === 409) return withRetryAfter('server')
  return { kind: 'fatal' }
}

/**
 * 服务商在流式输出中途返回的错误（不是 Error 对象）：如 Anthropic 的 { type: 'overloaded_error', message }，
 * OpenAI 的 { type, code, message }，或者包在 error 字段中
 */
function classifyStreamError(error: object): Failure {
  const nested = (error as { error?: unknown }).error
  const source = nested && typeof nested === 'object' ? nested : error
  const text = ['type', 'code', 'message'].map((key) => stringField(source, key)).join(' ')
  if (isContextOverflow(text)) return { kind: 'context-overflow' }
  if (/overload/i.test(text)) return { kind: 'overloaded' }
  if (/rate[ _-]?limit|too many requests/i.test(text)) return QUOTA_EXHAUSTED.test(text) ? { kind: 'fatal' } : { kind: 'rate-limit' }
  if (/server[ _-]?error|api[ _-]?error|internal|unavailable/i.test(text)) return { kind: 'server' }
  return { kind: 'fatal' }
}

/** 判断模型请求出错的类型 */
export function classifyFailure(error: unknown, now = Date.now()): Failure {
  // AI SDK 自己重试过的错误：看最后一次
  if (RetryError.isInstance(error)) return classifyFailure(error.lastError, now)
  const apiError = causeChain(error).find((item): item is APICallError => APICallError.isInstance(item))
  if (apiError) return classifyApiError(apiError, now)
  const network = classifyNetwork(error)
  if (network) return network
  if (error && typeof error === 'object' && !(error instanceof Error)) return classifyStreamError(error)
  return { kind: 'fatal' }
}

export interface RetryDecision {
  /** 这是这一轮的第几次重试（界面上显示） */
  attempt: number
  delayMs: number
}

export interface RetryPolicyOptions {
  now?: () => number
  /** 0～1 的随机数，用来让各次的间隔错开一些 */
  random?: () => number
}

/**
 * 一轮执行的重试状态：记录各类错误已经重试的次数。返回的函数判断这次出错能不能重试、等多久；不能重试时返回 undefined。
 * 执行有进展（完成了新的一轮）后由执行模块换一个新的，重新计算次数
 */
export function createRetryPolicy(options: RetryPolicyOptions = {}) {
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  let attempts = 0
  let retries = 0
  let timeouts = 0
  let unreachable = 0
  let unreachableSince: number | undefined

  // 间隔从 2 秒起翻倍，最长 10 秒；上下浮动 20%，以免几个请求同时重试
  const backoff = (count: number) => Math.min(MAX_DELAY, BASE_DELAY * 2 ** (count - 1)) * (0.8 + 0.4 * random())

  return (failure: Failure): RetryDecision | undefined => {
    let delay: number
    switch (failure.kind) {
      case 'fatal':
      case 'context-overflow':
        return undefined
      case 'timeout':
        if (timeouts >= MAX_TIMEOUT_RETRIES) return undefined
        timeouts++
        delay = BASE_DELAY
        break
      case 'unreachable':
        unreachableSince ??= now()
        if (now() - unreachableSince >= UNREACHABLE_WINDOW) return undefined
        unreachable++
        delay = Math.min(backoff(unreachable), MAX_DELAY)
        break
      default:
        if (retries >= MAX_RETRIES) return undefined
        if (failure.retryAfterMs !== undefined && failure.retryAfterMs > RETRY_AFTER_MAX) return undefined
        retries++
        delay = Math.max(backoff(retries), failure.retryAfterMs ?? 0)
    }
    return { attempt: ++attempts, delayMs: Math.ceil(delay) }
  }
}

/** 不能再重试时交给角色回复的错误说明 */
export function describeFailure(error: unknown, failure: Failure, retried: number): string {
  const message = errorMessage(error)
  if (failure.kind === 'context-overflow') {
    return `上下文超过了模型的上限，精简较早的工具结果后仍然放不下。可以换用上下文更长的模型，或者把任务拆成几部分分别完成（${message}）`
  }
  if (failure.retryAfterMs !== undefined && failure.retryAfterMs > RETRY_AFTER_MAX) {
    return `${message}（服务商要求 ${Math.ceil(failure.retryAfterMs / 60_000)} 分钟后再试）`
  }
  return retried > 0 ? `${message}（重试了 ${retried} 次仍然失败）` : message
}

/** 等待一段时间再重试；被打断时立即结束 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
