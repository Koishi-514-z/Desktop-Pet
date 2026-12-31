import { APICallError, RetryError } from 'ai'
import { describe, expect, it } from 'vitest'
import { classifyFailure, createRetryPolicy, describeFailure, MAX_RETRIES, sleep, UNREACHABLE_WINDOW } from '@/agent/retry'

function apiError(statusCode: number | undefined, options: { message?: string, body?: string, headers?: Record<string, string>, cause?: unknown } = {}) {
  return new APICallError({
    message: options.message ?? `HTTP ${statusCode}`,
    url: 'https://api.example.com/v1/chat/completions',
    requestBodyValues: {},
    statusCode,
    responseHeaders: options.headers,
    responseBody: options.body,
    cause: options.cause,
  })
}

// Node.js 的 fetch 出错时：TypeError('fetch failed')，真正的原因（带错误码）在 cause 中
function fetchFailed(code: string) {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(`getaddrinfo ${code}`), { code }) })
}

describe('判断模型请求出错的类型', () => {
  it('按状态码区分限流、繁忙、服务商出错、超时，其他的不重试', () => {
    expect(classifyFailure(apiError(429))).toEqual({ kind: 'rate-limit' })
    expect(classifyFailure(apiError(503))).toEqual({ kind: 'overloaded' })
    expect(classifyFailure(apiError(529))).toEqual({ kind: 'overloaded' })
    expect(classifyFailure(apiError(500))).toEqual({ kind: 'server' })
    expect(classifyFailure(apiError(502))).toEqual({ kind: 'server' })
    expect(classifyFailure(apiError(504))).toEqual({ kind: 'timeout' })
    expect(classifyFailure(apiError(401))).toEqual({ kind: 'fatal' })
    expect(classifyFailure(apiError(400, { message: 'invalid parameter' }))).toEqual({ kind: 'fatal' })
  })

  it('余额或额度用完时，即使是 429 也不重试', () => {
    expect(classifyFailure(apiError(429, { body: '{"error":{"code":"insufficient_quota"}}' }))).toEqual({ kind: 'fatal' })
    expect(classifyFailure(apiError(429, { message: '账户余额不足' }))).toEqual({ kind: 'fatal' })
  })

  it('读取服务商要求等待的时间（retry-after-ms、秒数或时间）', () => {
    const now = Date.parse('2026-12-12T00:00:00Z')
    expect(classifyFailure(apiError(429, { headers: { 'retry-after': '5' } }), now)).toEqual({ kind: 'rate-limit', retryAfterMs: 5000 })
    expect(classifyFailure(apiError(503, { headers: { 'retry-after-ms': '1500' } }), now)).toEqual({ kind: 'overloaded', retryAfterMs: 1500 })
    expect(classifyFailure(apiError(429, { headers: { 'retry-after': 'Sat, 12 Dec 2026 00:00:30 GMT' } }), now)).toEqual({ kind: 'rate-limit', retryAfterMs: 30_000 })
  })

  it('上下文超过模型的上限：各家服务商的说法', () => {
    expect(classifyFailure(apiError(400, { body: '{"error":{"code":"context_length_exceeded"}}' }))).toEqual({ kind: 'context-overflow' })
    expect(classifyFailure(apiError(400, { message: 'prompt is too long: 210000 tokens > 200000 maximum' }))).toEqual({ kind: 'context-overflow' })
    expect(classifyFailure(apiError(400, { message: 'The input token count (1200000) exceeds the maximum' }))).toEqual({ kind: 'context-overflow' })
    expect(classifyFailure(apiError(413))).toEqual({ kind: 'context-overflow' })
    // 流式输出中途的错误（不是 Error 对象）
    expect(classifyFailure({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' } })).toEqual({ kind: 'context-overflow' })
  })

  it('网络错误：连不上网络、超时、连接中断分开处理，证书错误不重试', () => {
    expect(classifyFailure(apiError(undefined, { cause: fetchFailed('ENOTFOUND') }))).toEqual({ kind: 'unreachable' })
    expect(classifyFailure(fetchFailed('EAI_AGAIN'))).toEqual({ kind: 'unreachable' })
    expect(classifyFailure(fetchFailed('ECONNRESET'))).toEqual({ kind: 'network' })
    expect(classifyFailure(fetchFailed('UND_ERR_HEADERS_TIMEOUT'))).toEqual({ kind: 'timeout' })
    expect(classifyFailure(new DOMException('The operation timed out', 'TimeoutError'))).toEqual({ kind: 'timeout' })
    expect(classifyFailure(new TypeError('terminated'))).toEqual({ kind: 'network' })
    expect(classifyFailure(new TypeError('Failed to fetch'))).toEqual({ kind: 'network' })
    expect(classifyFailure(fetchFailed('CERT_HAS_EXPIRED'))).toEqual({ kind: 'fatal' })
    expect(classifyFailure(apiError(undefined, { cause: fetchFailed('SELF_SIGNED_CERT_IN_CHAIN') }))).toEqual({ kind: 'fatal' })
  })

  it('流式输出中途服务商返回的错误', () => {
    expect(classifyFailure({ type: 'overloaded_error', message: 'Overloaded' })).toEqual({ kind: 'overloaded' })
    expect(classifyFailure({ error: { code: 'rate_limit_exceeded', message: 'Rate limit reached' } })).toEqual({ kind: 'rate-limit' })
    expect(classifyFailure({ type: 'api_error', message: 'Internal server error' })).toEqual({ kind: 'server' })
    expect(classifyFailure({ type: 'invalid_request_error', message: 'bad tool schema' })).toEqual({ kind: 'fatal' })
  })

  it('AI SDK 自己重试过的错误看最后一次；普通的错误不重试', () => {
    const error = new RetryError({ message: 'Failed after 3 attempts', reason: 'maxRetriesExceeded', errors: [apiError(500), apiError(503)] })
    expect(classifyFailure(error)).toEqual({ kind: 'overloaded' })
    expect(classifyFailure(new Error('401 Unauthorized'))).toEqual({ kind: 'fatal' })
    expect(classifyFailure('出错了')).toEqual({ kind: 'fatal' })
  })
})

describe('重试的次数与间隔', () => {
  const fixed = () => 0.5

  it('间隔从 2 秒起翻倍，最长 10 秒，最多重试 4 次', () => {
    const retry = createRetryPolicy({ random: fixed })
    const delays = Array.from({ length: MAX_RETRIES }, () => retry({ kind: 'rate-limit' })?.delayMs)
    expect(delays).toEqual([2000, 4000, 8000, 10_000])
    expect(retry({ kind: 'server' })).toBeUndefined()
  })

  it('服务商要求的等待时间更长时按它等；要等 1 分钟以上就不等了', () => {
    const retry = createRetryPolicy({ random: fixed })
    expect(retry({ kind: 'rate-limit', retryAfterMs: 15_000 })).toEqual({ attempt: 1, delayMs: 15_000 })
    expect(retry({ kind: 'rate-limit', retryAfterMs: 500 })).toEqual({ attempt: 2, delayMs: 4000 })
    expect(retry({ kind: 'rate-limit', retryAfterMs: 120_000 })).toBeUndefined()
  })

  it('超时只再试 1 次；参数错误、上下文超限不在这里重试', () => {
    const retry = createRetryPolicy({ random: fixed })
    expect(retry({ kind: 'timeout' })).toEqual({ attempt: 1, delayMs: 2000 })
    expect(retry({ kind: 'timeout' })).toBeUndefined()
    expect(retry({ kind: 'fatal' })).toBeUndefined()
    expect(retry({ kind: 'context-overflow' })).toBeUndefined()
  })

  it('连不上网络时在 1 分钟内一直重试，不占用其他错误的次数', () => {
    let now = 0
    const retry = createRetryPolicy({ random: fixed, now: () => now })
    let count = 0
    while (retry({ kind: 'unreachable' })) {
      count++
      now += 10_000
    }
    expect(count).toBe(UNREACHABLE_WINDOW / 10_000)
    expect(retry({ kind: 'network' })).toMatchObject({ delayMs: 2000 })
  })
})

describe('不能再重试时的说明', () => {
  it('说明重试的次数、服务商要求的等待时间，上下文超限时给出建议', () => {
    expect(describeFailure(new Error('401 Unauthorized'), { kind: 'fatal' }, 0)).toBe('401 Unauthorized')
    expect(describeFailure(new Error('Overloaded'), { kind: 'overloaded' }, 4)).toBe('Overloaded（重试了 4 次仍然失败）')
    expect(describeFailure(new Error('Rate limited'), { kind: 'rate-limit', retryAfterMs: 300_000 }, 0)).toBe('Rate limited（服务商要求 5 分钟后再试）')
    expect(describeFailure(new Error('prompt is too long'), { kind: 'context-overflow' }, 2)).toContain('换用上下文更长的模型')
  })

  it('等待可以被打断', async () => {
    const controller = new AbortController()
    const waiting = sleep(60_000, controller.signal)
    controller.abort(new Error('中断'))
    await expect(waiting).rejects.toThrow('中断')
    await expect(sleep(0)).resolves.toBeUndefined()
  })
})
