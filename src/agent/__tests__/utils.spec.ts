import { APICallError } from 'ai'
import { describe, expect, it } from 'vitest'
import { errorMessage } from '@/agent/utils'

function apiError(statusCode: number, responseBody: string): APICallError {
  return new APICallError({
    message: '',
    url: 'https://example.com/v1/chat/completions',
    requestBodyValues: {},
    statusCode,
    responseBody,
  })
}

describe('errorMessage', () => {
  it('有说明文字时原样返回', () => {
    expect(errorMessage(new Error('网络断开'))).toBe('网络断开')
    expect(errorMessage('超时')).toBe('超时')
  })

  it('接口错误没有说明时，用状态码和返回内容里的 message', () => {
    expect(errorMessage(apiError(401, '{"code":30014,"data":null,"message":"Token is invalid."}')))
      .toBe('接口返回 HTTP 401：Token is invalid.')
  })

  it('也认 { error: { message } } 和 { error: "..." } 两种格式', () => {
    expect(errorMessage(apiError(400, '{"error":{"message":"model not found"}}'))).toBe('接口返回 HTTP 400：model not found')
    expect(errorMessage(apiError(403, '{"error":"forbidden"}'))).toBe('接口返回 HTTP 403：forbidden')
  })

  it('返回内容不是 JSON 时截取开头，没有内容时只写状态码', () => {
    expect(errorMessage(apiError(502, '  Bad Gateway  '))).toBe('接口返回 HTTP 502：Bad Gateway')
    expect(errorMessage(apiError(500, ''))).toBe('接口返回 HTTP 500')
  })

  it('普通错误没有说明时用错误名', () => {
    expect(errorMessage(new TypeError(''))).toBe('TypeError')
  })
})
