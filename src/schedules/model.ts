import { formatDue, parseDue } from '@/tasks/model'

/**
 * 定时任务：到了时间，桌宠自动在后台去做一件事（如「每天早上 9 点整理新闻，存成文档」），做完后主动汇报。
 * 与待办的提醒不同：提醒只是到时说一声，定时任务会真的使用技能去做。
 * 这里是数据结构与时间的计算；保存与计时见 stores/schedules.ts，运行见 stores/chat.ts
 */

/** 什么时候运行。每天、每个工作日都是 weekly：只是包含的星期不同 */
export type ScheduleRule =
  | { type: 'once', at: number }
  /** days：星期几（0 为周日，与 Date.getDay 相同）；time：HH:mm */
  | { type: 'weekly', days: number[], time: string }
  /** day：几号；这个月没有这一天时（如 31 号）为月末 */
  | { type: 'monthly', day: number, time: string }

/**
 * 最近一次运行的情况。waiting：到时间了，在等其他事做完；lost：应用关闭或重启，没有做完；
 * missed：到时间时应用没有运行，过了太久，没有补上
 */
export type ScheduleRunStatus = 'waiting' | 'running' | 'done' | 'failed' | 'stopped' | 'lost' | 'missed'

export interface ScheduleRun {
  /** 开始运行的时间；错过的为原定的时间 */
  at: number
  status: ScheduleRunStatus
  error?: string
}

export interface Schedule {
  id: string
  title: string
  /** 到时间要做的事。运行时看不到设定时的对话，要写完整 */
  prompt: string
  rule: ScheduleRule
  enabled: boolean
  /** 下一次运行的时间；不会再运行时为 null */
  nextAt: number | null
  /** 运行过程与结果放在哪个会话（每个定时任务有自己的会话，第一次运行时新建） */
  sessionId?: string
  lastRun?: ScheduleRun
  /** 最近一次做成的结果，下一次运行时用来对照（如避免重复） */
  lastResult?: { at: number, summary: string }
  createdAt: number
  updatedAt: number
}

/** 新建或修改定时任务时的输入 */
export interface ScheduleInput {
  title: string
  prompt: string
  rule: ScheduleRule
}

export interface SchedulePatch extends Partial<ScheduleInput> {
  enabled?: boolean
}

// ===== 时间的计算 =====

function parseTime(time: string): [hours: number, minutes: number] {
  const [hours, minutes] = time.split(':').map(Number)
  return [hours!, minutes!]
}

/** after 之后的下一次运行时间（不含 after 本身）；不会再运行时为 null */
export function nextRunAt(rule: ScheduleRule, after: number): number | null {
  if (rule.type === 'once') return rule.at > after ? rule.at : null
  const start = new Date(after)
  const [hours, minutes] = parseTime(rule.time)
  if (rule.type === 'weekly') {
    // 今天的时间已经过了时，最远是下周的今天
    for (let offset = 0; offset <= 7; offset++) {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, hours, minutes)
      if (rule.days.includes(date.getDay()) && date.getTime() > after) return date.getTime()
    }
    return null
  }
  for (let offset = 0; offset <= 1; offset++) {
    const lastDay = new Date(start.getFullYear(), start.getMonth() + offset + 1, 0).getDate()
    const time = new Date(start.getFullYear(), start.getMonth() + offset, Math.min(rule.day, lastDay), hours, minutes).getTime()
    if (time > after) return time
  }
  return null
}

/** 从 dueAt（原定的一次）到 now 之间，最近的一次本应在什么时候运行：应用关了几天时只看最后一次 */
export function latestRunAt(rule: ScheduleRule, dueAt: number, now: number): number {
  let latest = dueAt
  for (let next = nextRunAt(rule, latest); next !== null && next <= now; next = nextRunAt(rule, latest)) latest = next
  return latest
}

// ===== 显示与填写 =====

export type ScheduleRepeat = 'once' | 'daily' | 'weekdays' | 'weekly' | 'monthly'

export const REPEAT_LABELS: Record<ScheduleRepeat, string> = {
  once: '只做一次',
  daily: '每天',
  weekdays: '每个工作日',
  weekly: '每周',
  monthly: '每月',
}

/** 按周一到周日排列；星期用 1～7 表示（7 为周日），比 0 为周日更不容易弄错 */
export const WEEKDAY_LABELS: Record<number, string> = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' }

/** 时间的填写形式，设置中的表单与技能的参数共用 */
export interface RuleInput {
  repeat: ScheduleRepeat
  /** 只做一次时的时间：YYYY-MM-DD HH:mm */
  at?: string
  /** 重复时在几点：HH:mm */
  time?: string
  /** 每周的星期几（1～7） */
  weekdays?: number[]
  /** 每月的几号 */
  day?: number
}

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
const WORKDAYS = [1, 2, 3, 4, 5]

function checkedTime(time: string | undefined): string {
  const match = time?.trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) throw new Error(time ? `无法识别的时刻：${time}，格式应为 HH:mm` : '没有说明几点运行')
  return `${match[1]!.padStart(2, '0')}:${match[2]}`
}

/** 检查填写的时间并转换为规则；填写有误时出错，说明哪里不对 */
export function buildRule(input: RuleInput): ScheduleRule {
  switch (input.repeat) {
    case 'once': {
      const parsed = parseDue(input.at ?? '')
      if (!parsed?.hasTime) throw new Error(input.at ? `无法识别的时间：${input.at}，格式应为 YYYY-MM-DD HH:mm` : '没有说明什么时候运行')
      return { type: 'once', at: parsed.due }
    }
    case 'daily':
      return { type: 'weekly', days: EVERY_DAY, time: checkedTime(input.time) }
    case 'weekdays':
      return { type: 'weekly', days: WORKDAYS, time: checkedTime(input.time) }
    case 'weekly': {
      const days = [...new Set((input.weekdays ?? []).filter((day) => day in WEEKDAY_LABELS).map((day) => day % 7))].sort((a, b) => a - b)
      if (!days.length) throw new Error('没有说明每周的星期几')
      return { type: 'weekly', days, time: checkedTime(input.time) }
    }
    case 'monthly': {
      const { day } = input
      if (!day || !Number.isInteger(day) || day < 1 || day > 31) throw new Error('没有说明每月的几号（1～31）')
      return { type: 'monthly', day, time: checkedTime(input.time) }
    }
  }
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 规则 → 填写形式（用于编辑） */
export function ruleInput(rule: ScheduleRule): RuleInput {
  if (rule.type === 'once') {
    const date = new Date(rule.at)
    return { repeat: 'once', at: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}` }
  }
  if (rule.type === 'monthly') return { repeat: 'monthly', day: rule.day, time: rule.time }
  if (rule.days.length === EVERY_DAY.length) return { repeat: 'daily', time: rule.time }
  if (rule.days.join() === WORKDAYS.join()) return { repeat: 'weekdays', time: rule.time }
  return { repeat: 'weekly', weekdays: rule.days.map((day) => day || 7).sort((a, b) => a - b), time: rule.time }
}

/** 时刻的可读形式，如「明天 09:00」 */
export function formatRunTime(time: number, now = new Date()): string {
  return formatDue({ due: time, dueHasTime: true }, now)
}

/** 规则的可读形式，如「每天 09:00」「每周一、周四 18:30」 */
export function describeRule(rule: ScheduleRule, now = new Date()): string {
  const input = ruleInput(rule)
  switch (input.repeat) {
    case 'once':
      return `${formatRunTime((rule as { at: number }).at, now)}，只做一次`
    case 'weekly':
      return `每${input.weekdays!.map((day) => WEEKDAY_LABELS[day]).join('、')} ${input.time}`
    case 'monthly':
      return `每月 ${input.day} 号 ${input.time}`
    default:
      return `${REPEAT_LABELS[input.repeat]} ${input.time}`
  }
}
