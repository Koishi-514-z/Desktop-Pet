/**
 * 各项角色状态共用的小工具：解析模型输出的值、按半衰期淡化
 */

/** 数字或者数字的字符串，其他的返回 null */
export function toNumber(value: unknown): number | null {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) ? number : null
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 模型输出的一段文字：合并空白、限制长度；不是字符串时为空字符串 */
export function cleanText(value: unknown, length: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, length) : ''
}

/** 经过 elapsed 毫秒后，按半衰期 halfLife 淡化后的值 */
export function fade(value: number, elapsed: number, halfLife: number): number {
  return value * 0.5 ** (Math.max(0, elapsed) / halfLife)
}
