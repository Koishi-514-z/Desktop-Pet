import type { RuleInput, ScheduleRule } from '@/schedules/model'
import { describe, expect, it } from 'vitest'
import { buildRule, describeRule, latestRunAt, nextRunAt, ruleInput } from '@/schedules/model'
import { buildScheduleBackground, scheduleReportEvent } from '@/schedules/prompts'

const at = (text: string) => new Date(text.replace(' ', 'T')).getTime()
const show = (time: number | null) => {
  if (time === null) return null
  const input = ruleInput({ type: 'once', at: time })
  return input.at
}

// 2026-12-12 是周六
const NOW = at('2026-12-12 10:30')

describe('定时任务的时间', () => {
  const next = (input: RuleInput, after = NOW) => show(nextRunAt(buildRule(input), after))

  it('只做一次：过去了就没有下一次', () => {
    expect(next({ repeat: 'once', at: '2026-12-12 11:00' })).toBe('2026-12-12 11:00')
    expect(next({ repeat: 'once', at: '2026-12-12 10:30' })).toBeNull()
  })

  it('每天、工作日、每周几天：今天的还没到就是今天，过了就是下一个符合的日子', () => {
    expect(next({ repeat: 'daily', time: '22:00' })).toBe('2026-12-12 22:00')
    expect(next({ repeat: 'daily', time: '9:00' })).toBe('2026-12-13 09:00')
    expect(next({ repeat: 'weekdays', time: '22:00' })).toBe('2026-12-14 22:00')
    expect(next({ repeat: 'weekly', weekdays: [3, 7], time: '08:00' })).toBe('2026-12-13 08:00')
    expect(next({ repeat: 'weekly', weekdays: [6], time: '10:30' })).toBe('2026-12-19 10:30')
  })

  it('每月：没有这一天时为月末，跨年', () => {
    expect(next({ repeat: 'monthly', day: 15, time: '09:00' })).toBe('2026-12-15 09:00')
    expect(next({ repeat: 'monthly', day: 1, time: '09:00' })).toBe('2027-01-01 09:00')
    expect(next({ repeat: 'monthly', day: 31, time: '09:00' }, at('2027-01-31 09:00'))).toBe('2027-02-28 09:00')
  })

  it('错过了好几次时找到最近的一次', () => {
    const rule = buildRule({ repeat: 'daily', time: '09:00' })
    expect(show(latestRunAt(rule, at('2026-12-08 09:00'), NOW))).toBe('2026-12-12 09:00')
    expect(show(latestRunAt(rule, at('2026-12-12 09:00'), NOW))).toBe('2026-12-12 09:00')
  })

  it('填写有误时说明哪里不对', () => {
    expect(() => buildRule({ repeat: 'daily' })).toThrow('没有说明几点')
    expect(() => buildRule({ repeat: 'daily', time: '25:00' })).toThrow('无法识别的时刻：25:00')
    expect(() => buildRule({ repeat: 'once', at: '2026-12-12' })).toThrow('无法识别的时间')
    expect(() => buildRule({ repeat: 'weekly', time: '09:00' })).toThrow('星期几')
    expect(() => buildRule({ repeat: 'monthly', time: '09:00', day: 32 })).toThrow('几号')
  })

  it('填写形式与规则可以互相转换；可读的说明', () => {
    const inputs: [RuleInput, string][] = [
      [{ repeat: 'once', at: '2026-12-13 09:05' }, '明天 09:05，只做一次'],
      [{ repeat: 'daily', time: '09:00' }, '每天 09:00'],
      [{ repeat: 'weekdays', time: '18:30' }, '每个工作日 18:30'],
      [{ repeat: 'weekly', weekdays: [1, 7], time: '09:00' }, '每周一、周日 09:00'],
      [{ repeat: 'monthly', day: 1, time: '09:00' }, '每月 1 号 09:00'],
    ]
    for (const [input, text] of inputs) {
      const rule: ScheduleRule = buildRule(input)
      expect(ruleInput(rule)).toEqual(input)
      expect(describeRule(rule, new Date(NOW))).toBe(text)
    }
  })
})

describe('定时任务的说明', () => {
  const schedule = { title: '整理新闻', rule: buildRule({ repeat: 'daily', time: '09:00' }) }

  it('执行阶段：说明用户不一定在，附上上一次的结果与补做的原因', () => {
    const first = buildScheduleBackground(schedule)
    expect(first).toContain('定时任务「整理新闻」（每天 09:00）')
    expect(first).toContain('不能向用户提问')
    expect(first).not.toContain('上一次的结果')
    expect(first).not.toContain('现在补上')

    const second = buildScheduleBackground({ ...schedule, lastResult: { at: at('2026-12-11 09:00'), summary: '昨天的五条新闻' } }, at('2026-12-12 09:00'))
    expect(second).toMatch(/原定在 .*2026.*运行，当时应用没有运行，现在补上/)
    expect(second).toMatch(/## 上一次的结果[\s\S]*不要照搬[\s\S]*昨天的五条新闻/)
  })

  it('汇报：做完、没有做成，以及不需要动手的', () => {
    expect(scheduleReportEvent({ title: '整理新闻' }, 'done', '整理')).toContain('做完了')
    expect(scheduleReportEvent({ title: '整理新闻' }, 'failed', '整理')).toContain('没有做成')
    expect(scheduleReportEvent({ title: '早安' }, 'chat', '跟我说句早安')).toContain('用户希望你这时候：跟我说句早安')
    expect(scheduleReportEvent({ title: '整理新闻', lateFrom: NOW }, 'done', '整理')).toContain('请顺便说明晚了')
  })
})
