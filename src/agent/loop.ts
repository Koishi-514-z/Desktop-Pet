/**
 * 检测原地打转（参考 OpenCode 的 doom_loop）：模型用完全相同的参数连续调用同一个工具，结果不会有变化，多半是卡住了。
 * - 第一次发现（连续第 3 次）：这次不执行，告诉模型换一种做法；
 * - 之后再发现（同一个调用接着重复，或者后来又在别的调用上打转）：停止执行工具，进行一轮总结（与轮数用完时相同，见 executor.ts）。
 *
 * 有了这层兜底，工具调用的轮数上限可以放宽，需要很多步的任务不会做到一半就被截断
 */

/** 连续几次相同的调用算是打转 */
export const LOOP_THRESHOLD = 3

export type LoopCheck =
  | { action: 'run' }
  /** 不执行这次调用，提醒模型换一种做法 */
  | { action: 'refuse', message: string }
  /** 不执行这次调用，并停止执行工具 */
  | { action: 'stop', message: string }

/** 序列化参数：对象的键排好序，键的顺序不同的相同参数也能认出来 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  }) ?? ''
}

/** 一次执行中的检测：每次执行工具前调用，按调用的顺序（同一轮中并行的调用也算）判断 */
export function createLoopGuard(threshold = LOOP_THRESHOLD) {
  let last: string | undefined
  let count = 0
  let warned = false
  return (toolName: string, input: unknown): LoopCheck => {
    const signature = `${toolName}\n${stableStringify(input)}`
    count = signature === last ? count + 1 : 1
    last = signature
    if (count < threshold) return { action: 'run' }
    if (!warned) {
      warned = true
      return {
        action: 'refuse',
        message: `已经连续 ${count - 1} 次用完全相同的参数调用 ${toolName} 了，结果不会有变化，这次没有执行。`
          + '请换一种做法（如换参数、换工具，或者先检查前面的结果哪里不对）；确实做不到就停下来说明原因',
      }
    }
    return { action: 'stop', message: `又在用相同的参数重复调用 ${toolName}，没有进展，这次没有执行，执行到此为止` }
  }
}
