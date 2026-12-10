import { DAY_START_HOUR, lunarDate } from '@/proactive/triggers'

/**
 * 作息用到的日历：一天从凌晨 5 点算起（深夜 1 点还算前一天的夜里）、休息日（周末与法定假期）、农历日期。
 *
 * 法定假期按通常的放假安排推算（如国庆 10 月 1 日到 7 日），不知道每年具体的调休：
 * 调休上班的周末仍然算周末，个别年份假期的头尾可能差一两天
 */

/** 这个时间算哪一天（返回那天的中午 12 点）：凌晨 5 点之前还算前一天的夜里 */
export function dayOf(now: number): Date {
  const date = new Date(now)
  const offset = date.getHours() < DAY_START_HOUR ? -1 : 0
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset, 12)
}

/** 往后（负数往前）数 days 天，返回那天的中午 12 点 */
export function addDays(day: Date, days: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + days, 12)
}

/** 清明在 4 月几日（寿星公式，适用于 2000～2099 年） */
export function qingmingDate(year: number): number {
  const y = year % 100
  return Math.floor(y * 0.2422 + 4.81) - Math.floor(y / 4)
}

/** 是不是除夕：农历新年的前一天（腊月有时只有二十九天，不能只看腊月三十） */
export function isLunarNewYearEve(day: Date): boolean {
  const tomorrow = lunarDate(addDays(day, 1).getTime())
  return !!tomorrow && !tomorrow.leap && tomorrow.month === 1 && tomorrow.day === 1
}

/**
 * 这一天在哪个法定假期里，如「国庆假期」「端午节」；不放假时返回 null。
 * 春节从除夕放到正月初六，劳动节 5 月 1 日到 5 日，国庆 10 月 1 日到 7 日，元旦、清明、端午、中秋只算当天。
 * 不支持农历时不知道春节、端午、中秋
 */
export function holidayOf(day: Date): string | null {
  const month = day.getMonth() + 1
  const date = day.getDate()
  if (month === 1 && date === 1) return '元旦'
  if (month === 4 && date === qingmingDate(day.getFullYear())) return '清明节'
  if (month === 5 && date <= 5) return '劳动节假期'
  if (month === 10 && date <= 7) return '国庆假期'
  const lunar = lunarDate(day.getTime())
  if (lunar && !lunar.leap) {
    if (lunar.month === 1 && lunar.day <= 6) return '春节假期'
    if (lunar.month === 5 && lunar.day === 5) return '端午节'
    if (lunar.month === 8 && lunar.day === 15) return '中秋节'
  }
  return isLunarNewYearEve(day) ? '春节假期' : null
}

/** 这一天为什么休息：法定假期的名称，或者「周末」；要上班上学的日子返回 null */
export function restOf(day: Date): string | null {
  const holiday = holidayOf(day)
  if (holiday) return holiday
  const weekday = day.getDay()
  return weekday === 0 || weekday === 6 ? '周末' : null
}

const LUNAR_MONTHS = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊']
const LUNAR_DIGITS = ['一', '二', '三', '四', '五', '六', '七', '八', '九']

/** 农历的日子，如「初八」「十五」「廿三」 */
function lunarDayLabel(day: number): string {
  if (day % 10 === 0) return ['初十', '二十', '三十'][day / 10 - 1]!
  return `${['初', '十', '廿'][Math.floor(day / 10)]!}${LUNAR_DIGITS[day % 10 - 1]!}`
}

/** 农历日期，如「腊月初八」「闰六月十五」；不支持农历时返回空字符串 */
export function lunarLabel(time: number): string {
  const lunar = lunarDate(time)
  if (!lunar) return ''
  return `${lunar.leap ? '闰' : ''}${LUNAR_MONTHS[lunar.month - 1]!}月${lunarDayLabel(lunar.day)}`
}
