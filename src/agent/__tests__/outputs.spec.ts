import type { ToolExecutionOptions } from 'ai'
import { tool } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createOutputStore, createReadOutputTool, MAX_OUTPUT_CHARS, modelOutputOf, READ_OUTPUT_TOOL, ToolRefusedError, wrapTools } from '@/agent/outputs'

const options = { toolCallId: 'call-1', messages: [] } as ToolExecutionOptions
const sizeOf = (value: unknown) => (typeof value === 'string' ? value.length : JSON.stringify(value).length)

describe('统一的工具结果上限', () => {
  it('没有超过上限时原样交给模型', () => {
    const store = createOutputStore()
    const output = { type: 'json' as const, value: { path: 'D:\\a.txt', content: 'x'.repeat(1000) } }
    expect(store.bound('call-1', {}, output)).toBe(output)
    expect(store.size).toBe(0)
  })

  it('只截短最长的几段文字，短字段保持原样；注明怎样读取后面的内容', () => {
    const store = createOutputStore()
    const value = { path: 'D:\\big.txt', totalChars: 120_000, content: 'a'.repeat(60_000), display: { content: 'b'.repeat(60_000) } }
    const result = store.bound('call-1', value, { type: 'json', value })
    expect(result.type).toBe('json')
    const bounded = (result as unknown as { value: typeof value }).value
    expect(sizeOf(bounded)).toBeLessThanOrEqual(MAX_OUTPUT_CHARS)
    expect(bounded.path).toBe('D:\\big.txt')
    expect(bounded.totalChars).toBe(120_000)
    expect(bounded.content).toMatch(/^a+……（这段共 60000 字，这里只有前 (\d+) 字。后面的内容用 read_tool_output 读取：id「out-1」，field「content」，offset \1）$/)
    expect(bounded.display.content).toContain('field「display.content」')
    expect(store.size).toBe(1)
  })

  it('文字结果、项数很多的列表也不超过上限', () => {
    const store = createOutputStore()
    const text = store.bound('call-1', 'x', { type: 'text', value: '字'.repeat(100_000) })
    expect(text.type).toBe('text')
    expect(sizeOf((text as { value: string }).value)).toBeLessThanOrEqual(MAX_OUTPUT_CHARS)
    expect((text as { value: string }).value).toContain('id「out-1」，offset')

    const list = Array.from({ length: 20_000 }, (_, i) => ({ i }))
    const result = store.bound('call-2', list, { type: 'json', value: list })
    expect(result.type).toBe('text')
    expect(sizeOf((result as { value: string }).value)).toBeLessThanOrEqual(MAX_OUTPUT_CHARS)
    expect((result as { value: string }).value).toContain('id「out-2」，offset')
  })

  it('按字符截取，不会把表情截成两半', () => {
    const store = createOutputStore()
    const value = { content: '😀'.repeat(30_000) }
    const bounded = (store.bound('call-1', value, { type: 'json', value }) as unknown as { value: { content: string } }).value.content
    expect(bounded).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  })

  it('同一个结果只截短、保存一次；调用 id 重复但结果不同时分别保存', () => {
    const store = createOutputStore()
    const value = { content: 'a'.repeat(50_000) }
    const first = store.bound('call_0', value, { type: 'json', value })
    expect(store.bound('call_0', value, { type: 'json', value })).toBe(first)
    expect(store.size).toBe(1)
    const other = { content: 'b'.repeat(50_000) }
    store.bound('call_0', other, { type: 'json', value: other })
    expect(store.size).toBe(2)
  })

  it('分段读取被截短的内容：按字段与位置，读到结尾为止', () => {
    const store = createOutputStore()
    const content = Array.from({ length: 50_000 }, (_, i) => String(i % 10)).join('')
    const value = { path: 'a.txt', content }
    store.bound('call-1', value, { type: 'json', value })

    const first = store.read('out-1', { field: 'content', offset: 100, maxChars: 30_000 })
    expect(first).toMatchObject({ id: 'out-1', field: 'content', totalChars: 50_000, offset: 100, nextOffset: 30_100 })
    expect(first.content).toBe(content.slice(100, 30_100))
    const rest = store.read('out-1', { field: 'content', offset: 30_100, maxChars: 30_000 })
    expect(rest.content).toBe(content.slice(30_100))
    expect(rest.note).toBe('已经读到结尾')
    expect(store.read('out-1', { field: 'content', offset: 60_000 }).note).toContain('超出了范围')
    // 整个结果按 JSON 读取
    expect(store.read('out-1').content).toBe(JSON.stringify(value).slice(0, 20_000))

    expect(() => store.read('out-9')).toThrow('可以读取的有：out-1')
    expect(() => store.read('out-1', { field: 'display.content' })).toThrow('没有字段')
  })

  it('read_tool_output 工具', async () => {
    const store = createOutputStore()
    const value = { content: 'a'.repeat(50_000) }
    store.bound('call-1', value, { type: 'json', value })
    const read = createReadOutputTool(store)
    const result = await read.execute!({ id: 'out-1', field: 'content', offset: 49_000 }, options)
    expect(result).toMatchObject({ content: 'a'.repeat(1000), note: '已经读到结尾' })
  })
})

describe('包装交给模型的工具', () => {
  const big = { content: 'a'.repeat(50_000) }
  const execute = vi.fn<() => Promise<typeof big>>(async () => big)
  const tools = {
    read_big: tool({ description: '读取', inputSchema: z.object({}), execute }),
    custom: tool({
      description: '自定义的结果',
      inputSchema: z.object({}),
      execute: async () => ({ secret: 'x', text: 'b'.repeat(50_000) }),
      toModelOutput: ({ output }) => ({ type: 'text', value: output.text }),
    }),
  }

  it('结果交给模型前截短（工具自己的 toModelOutput 之后），工具返回的结果本身不变', async () => {
    const store = createOutputStore()
    const wrapped = wrapTools({ ...tools, [READ_OUTPUT_TOOL]: createReadOutputTool(store) }, store, () => undefined)
    const output = await wrapped.read_big!.execute!({}, options)
    expect(output).toBe(big)
    const model = await modelOutputOf(wrapped.read_big, { toolCallId: 'call-1', input: {}, output })
    expect(sizeOf((model as { value: unknown }).value)).toBeLessThanOrEqual(MAX_OUTPUT_CHARS)

    const custom = await wrapped.custom!.execute!({}, options)
    const customModel = await modelOutputOf(wrapped.custom, { toolCallId: 'call-2', input: {}, output: custom })
    expect(customModel.type).toBe('text')
    expect((customModel as { value: string }).value).toContain('id「out-2」')
    expect((customModel as { value: string }).value).not.toContain('secret')
    // 读出的内容不再截短
    expect(wrapped[READ_OUTPUT_TOOL]!.toModelOutput).toBeUndefined()
  })

  it('执行前检查：被拒绝的调用不执行，原因作为错误交给模型', async () => {
    execute.mockClear()
    const guard = vi.fn<(name: string, input: unknown) => string | undefined>(() => undefined)
    const store = createOutputStore()
    const wrapped = wrapTools(tools, store, guard)
    await wrapped.read_big!.execute!({ a: 1 }, options)
    expect(guard).toHaveBeenCalledWith('read_big', { a: 1 })
    guard.mockReturnValue('不再执行工具')
    const refused = wrapped.read_big!.execute!({}, options) as Promise<unknown>
    await expect(refused).rejects.toThrow('不再执行工具')
    await expect(refused).rejects.toBeInstanceOf(ToolRefusedError)
    expect(execute).toHaveBeenCalledTimes(1)
  })
})
