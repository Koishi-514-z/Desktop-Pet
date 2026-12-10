import { formatClock } from '@/proactive/triggers'

/**
 * 设置面板「角色状态」页共用的时间格式
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** 多久以前，如「刚刚」「5 分钟前」「3 小时前」「2 天前」 */
export function timeAgo(at: number, now: number): string {
  const elapsed = now - at
  if (elapsed < MINUTE) return '刚刚'
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} 分钟前`
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} 小时前`
  const days = Math.floor(elapsed / DAY)
  if (days < 30) return `${days} 天前`
  if (days < 365) return `${Math.floor(days / 30)} 个月前`
  return `${Math.floor(days / 365)} 年前`
}

/** 如「12 月 7 日 07:40」，不是今年的带上年份 */
export function formatStamp(at: number, now: number): string {
  const date = new Date(at)
  const year = date.getFullYear() === new Date(now).getFullYear() ? '' : `${date.getFullYear()} 年 `
  return `${year}${date.getMonth() + 1} 月 ${date.getDate()} 日 ${formatClock(at)}`
}

/** 0~100 的值：取整 */
export function score(value: number): number {
  return Math.round(value)
}
