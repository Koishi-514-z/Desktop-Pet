import type { ToolExecutionOptions, ToolResultPart, ToolSet } from 'ai'
import { tool } from 'ai'
import { z } from 'zod'

/**
 * 统一的工具结果上限（参考 OpenCode 的 tool-output.ts）：交给模型的工具结果太长时，把其中最长的几段文字截短到同样的长度
 * （路径、数量、说明等短字段保持原样），完整的结果保存在这次执行中，模型需要时用 read_tool_output 分段读取被截掉的部分。
 *
 * 只影响交给模型的内容：界面上的结果卡片、交给角色回复的执行记录仍然使用工具返回的完整结果。
 * 各技能自己也控制了结果的长度（如读文件默认 2.4 万字），一般只有没有控制长度的工具（如 MCP 工具）、
 * 或者附带了很长的结果卡片的工具才会超过这个上限
 */

/** 交给模型的工具结果（AI SDK 的 ToolResultOutput） */
export type ToolOutput = ToolResultPart['output']
type JsonValue = Extract<ToolOutput, { type: 'json' }>['value']

/** 分段读取被截短的工具结果的工具名 */
export const READ_OUTPUT_TOOL = 'read_tool_output'
/** 交给模型的一个工具结果的长度上限，按序列化后的字数计算 */
export const MAX_OUTPUT_CHARS = 40_000
/** 截短时每段文字至少保留的字数 */
const MIN_KEPT_CHARS = 200
/** 文字都截短了仍然太长、只能截取开头时，给说明留出的字数 */
const MARKER_ROOM = 200
/** read_tool_output 一次默认读取、最多读取的字数（比上面的上限小，读出的内容不会再被截短） */
const READ_DEFAULT_CHARS = 20_000
const READ_MAX_CHARS = 30_000

/** 最后一轮（轮数用完或者在原地打转被停下后的总结）中调用工具时的错误 */
export const FINAL_STEP_ERROR = '已经停止执行工具，这一轮不会再执行：请根据已有的结果总结'

/** 交给模型的工具结果：工具自己定义了 toModelOutput 时用它，否则与 AI SDK 的默认做法相同（文字原样交给模型，其他按 JSON） */
export async function modelOutputOf(
  item: ToolSet[string] | undefined,
  call: { toolCallId: string, input: unknown, output: unknown },
): Promise<ToolOutput> {
  if (item?.toModelOutput) return item.toModelOutput(call)
  return typeof call.output === 'string' ? { type: 'text', value: call.output } : { type: 'json', value: (call.output ?? null) as JsonValue }
}

// 按字符（而不是 UTF-16 编码单元）计数与截取，不会把表情等字符截成两半
const charsOf = (text: string) => Array.from(text)

const sizeOf = (value: unknown) => (typeof value === 'string' ? value.length : (JSON.stringify(value)?.length ?? 0))

function markerText(id: string, path: string, kept: number, total: number): string {
  const field = path ? `，field「${path}」` : ''
  return `……（这段共 ${total} 字，这里只有前 ${kept} 字。后面的内容用 ${READ_OUTPUT_TOOL} 读取：id「${id}」${field}，offset ${kept}）`
}

/** 把长于 cap 字的文字截短到 cap 字，并注明后面的内容怎样读取 */
function shrinkStrings(value: unknown, cap: number, id: string, path: string[] = []): unknown {
  if (typeof value === 'string') {
    // 编码单元不多于 cap 时字符一定不多于 cap，不用逐字计数
    if (value.length <= cap) return value
    const chars = charsOf(value)
    if (chars.length <= cap) return value
    return `${chars.slice(0, cap).join('')}${markerText(id, path.join('.'), cap, chars.length)}`
  }
  if (Array.isArray(value)) return value.map((item, index) => shrinkStrings(item, cap, id, [...path, String(index)]))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shrinkStrings(item, cap, id, [...path, key])]))
  }
  return value
}

function longestString(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (value && typeof value === 'object') return Math.max(0, ...Object.values(value).map(longestString))
  return 0
}

/** 截短超过上限的结果：id 为保存完整结果用的 id */
function boundValue(value: unknown, id: string): ToolOutput {
  // 找出结果不超过上限时，每段文字最多能保留多少字（二分查找），把更长的文字都截短到这个长度
  const fits = (cap: number) => sizeOf(shrinkStrings(value, cap, id)) <= MAX_OUTPUT_CHARS
  let low = MIN_KEPT_CHARS
  let high = longestString(value)
  if (high > low && fits(low)) {
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (fits(middle)) low = middle
      else high = middle - 1
    }
    const shrunk = shrinkStrings(value, low, id)
    return typeof shrunk === 'string' ? { type: 'text', value: shrunk } : { type: 'json', value: shrunk as JsonValue }
  }
  // 文字都截短了仍然太长（如项数很多的列表）：按序列化后的文字截取开头
  const chars = charsOf(typeof value === 'string' ? value : JSON.stringify(value))
  const kept = MAX_OUTPUT_CHARS - MARKER_ROOM
  return { type: 'text', value: `${chars.slice(0, kept).join('')}${markerText(id, '', kept, chars.length)}` }
}

function valueAt(root: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>(
    (current, key) => (current && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined),
    root,
  )
}

export interface ReadOutputRequest {
  /** 结果中的字段，如 display.content；省略时读取整个结果 */
  field?: string
  offset?: number
  maxChars?: number
}

/** 一次执行中被截短的工具结果 */
export interface OutputStore {
  /** 保存了几个被截短的结果 */
  readonly size: number
  /** 检查交给模型的结果，超过上限时截短并保存完整的结果；output 为工具返回的结果 */
  bound: (toolCallId: string, output: unknown, modelOutput: ToolOutput) => ToolOutput
  read: (id: string, request?: ReadOutputRequest) => Record<string, unknown>
}

export function createOutputStore(): OutputStore {
  const outputs = new Map<string, unknown>()
  // AI SDK 生成消息时会对同一个结果多次调用 toModelOutput，同一个结果只截短、保存一次。
  // 部分服务商的调用 id 只在一次响应内唯一（如每轮都从 call_0 开始），所以还要核对是不是同一个结果
  const bounded = new Map<string, { output: unknown, result: ToolOutput }>()

  return {
    get size() {
      return outputs.size
    },

    bound(toolCallId, output, modelOutput) {
      const cached = bounded.get(toolCallId)
      if (cached && cached.output === output) return cached.result
      let result = modelOutput
      if ((modelOutput.type === 'text' || modelOutput.type === 'json') && sizeOf(modelOutput.value) > MAX_OUTPUT_CHARS) {
        const id = `out-${outputs.size + 1}`
        outputs.set(id, modelOutput.value)
        result = boundValue(modelOutput.value, id)
      }
      bounded.set(toolCallId, { output, result })
      return result
    },

    read(id, { field, offset = 0, maxChars = READ_DEFAULT_CHARS } = {}) {
      if (!outputs.has(id)) {
        const ids = [...outputs.keys()]
        throw new Error(`没有 id 为「${id}」的结果${ids.length ? `，可以读取的有：${ids.join('、')}` : ''}`)
      }
      const value = field ? valueAt(outputs.get(id), field) : outputs.get(id)
      if (value === undefined) throw new Error(`结果「${id}」中没有字段「${field}」：照抄截短处注明的 field`)
      const chars = charsOf(typeof value === 'string' ? value : JSON.stringify(value))
      const base = { id, ...(field ? { field } : {}), totalChars: chars.length, offset }
      if (offset >= chars.length && chars.length > 0) return { ...base, content: '', note: `offset 超出了范围：这段一共只有 ${chars.length} 字` }
      const end = Math.min(chars.length, offset + maxChars)
      return {
        ...base,
        content: chars.slice(offset, end).join(''),
        ...(end < chars.length
          ? { nextOffset: end, note: `还有 ${chars.length - end} 字，需要时用 offset: ${end} 接着读取` }
          : { note: '已经读到结尾' }),
      }
    },
  }
}

/** 分段读取被截短的工具结果 */
export function createReadOutputTool(store: OutputStore) {
  return tool({
    description: '分段读取这次执行中太长、被截短了的工具结果。被截短的地方注明了 id、field 与 offset，照抄即可',
    inputSchema: z.object({
      id: z.string().min(1).describe('被截短的结果的 id，如 out-1'),
      field: z.string().optional().describe('截短处注明的 field（如 display.content）；没有注明时省略'),
      offset: z.number().int().min(0).optional().describe('从第几个字开始读取（从 0 开始），一般照抄截短处注明的 offset'),
      maxChars: z.number().int().min(1000).max(READ_MAX_CHARS).optional().describe(`最多读取多少字，默认 ${READ_DEFAULT_CHARS}`),
    }),
    execute: async ({ id, ...request }) => store.read(id, request),
  })
}

/**
 * 执行工具前的检查：返回拒绝执行的原因，照常执行时返回 undefined。
 * 如最后一轮（总结）中不再执行工具：这一轮一般用 toolChoice: 'none' 禁止调用，但不支持它的模型（见 executor.ts）仍然可能调用；
 * 又如在原地打转时不再执行重复的调用（见 loop.ts）
 */
export type ToolGuard = (toolName: string, input: unknown) => string | undefined

/** 被 ToolGuard 拒绝、没有执行的调用的错误 */
export class ToolRefusedError extends Error {
  override name = 'ToolRefusedError'
}

/**
 * 包装交给模型的工具：
 * - 结果交给模型前统一检查长度，太长时截短（见上），工具返回的结果本身不变；
 * - 执行前经过 guard 检查，被拒绝的调用不执行，原因作为错误交给模型
 */
export function wrapTools(tools: ToolSet, store: OutputStore, guard: ToolGuard): ToolSet {
  return Object.fromEntries(Object.entries(tools).map(([name, item]) => {
    const { execute } = item
    if (!execute) return [name, item]
    const wrapped = {
      ...item,
      execute: (input: unknown, options: ToolExecutionOptions) => {
        const refused = guard(name, input)
        return refused === undefined ? execute(input, options) : Promise.reject(new ToolRefusedError(refused))
      },
      // read_tool_output 读出的内容有自己的上限，不再截短
      ...(name === READ_OUTPUT_TOOL
        ? {}
        : { toModelOutput: async (call: { toolCallId: string, input: unknown, output: unknown }) => store.bound(call.toolCallId, call.output, await modelOutputOf(item, call)) }),
    }
    return [name, wrapped as ToolSet[string]]
  }))
}
