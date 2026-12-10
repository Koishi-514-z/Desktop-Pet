import { describe, expect, it } from 'vitest'
import { formatSessionTime, groupSessionsByDate } from '@/components/chat-sessions'

// 2026-12-11 15:30（本地时间）
const NOW = new Date(2026, 11, 11, 15, 30).getTime()

function at(year: number, month: number, day: number, hour = 12, minute = 0) {
  return new Date(year, month - 1, day, hour, minute).getTime()
}

describe('会话列表按日期分组', () => {
  it('分成今天、昨天、最近 7 天、更早，组内保持原来的顺序', () => {
    const sessions = [
      { id: 'a', updatedAt: at(2026, 12, 11, 15, 0) },
      { id: 'b', updatedAt: at(2026, 12, 11, 0, 1) },
      { id: 'c', updatedAt: at(2026, 12, 10, 23, 59) },
      { id: 'd', updatedAt: at(2026, 12, 10, 0, 0) },
      { id: 'e', updatedAt: at(2026, 12, 5, 9, 0) },
      { id: 'f', updatedAt: at(2026, 12, 4, 23, 0) },
      { id: 'g', updatedAt: at(2025, 3, 1) },
    ]
    const groups = groupSessionsByDate(sessions, NOW)
    expect(groups.map((group) => [group.label, group.sessions.map((session) => session.id)])).toEqual([
      ['今天', ['a', 'b']],
      ['昨天', ['c', 'd']],
      ['最近 7 天', ['e']],
      ['更早', ['f', 'g']],
    ])
  })

  it('没有会话的分组不返回', () => {
    expect(groupSessionsByDate([], NOW)).toEqual([])
    expect(groupSessionsByDate([{ updatedAt: at(2024, 1, 1) }], NOW).map((group) => group.label)).toEqual(['更早'])
  })
})

describe('会话列表中的时间', () => {
  it('一小时内为相对时间', () => {
    expect(formatSessionTime(NOW - 30_000, NOW)).toBe('刚刚')
    expect(formatSessionTime(NOW - 5 * 60_000, NOW)).toBe('5 分钟前')
  })

  it('今天和昨天为时刻，更早的为日期，往年的带年份', () => {
    expect(formatSessionTime(at(2026, 12, 11, 9, 5), NOW)).toBe('09:05')
    expect(formatSessionTime(at(2026, 12, 10, 22, 40), NOW)).toBe('22:40')
    expect(formatSessionTime(at(2026, 12, 8, 10, 0), NOW)).toBe('12月8日')
    expect(formatSessionTime(at(2025, 11, 6), NOW)).toBe('2025/11/6')
  })
})
