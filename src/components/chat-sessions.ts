// 对话面板的会话列表：按最后更新的日期分组，以及列表中显示的时间

export interface SessionGroup<T> {
  label: string
  sessions: T[]
}

const DAY = 24 * 3600_000

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** 按最后更新的日期分成「今天」「昨天」「最近 7 天」「更早」，组内保持原来的顺序，空的分组不返回 */
export function groupSessionsByDate<T extends { updatedAt: number }>(sessions: T[], now = Date.now()): SessionGroup<T>[] {
  const today = startOfDay(now)
  const groups: SessionGroup<T>[] = [
    { label: '今天', sessions: [] },
    { label: '昨天', sessions: [] },
    { label: '最近 7 天', sessions: [] },
    { label: '更早', sessions: [] },
  ]
  for (const session of sessions) {
    const day = startOfDay(session.updatedAt)
    const index = day >= today ? 0 : day >= today - DAY ? 1 : day >= today - 6 * DAY ? 2 : 3
    groups[index]!.sessions.push(session)
  }
  return groups.filter((group) => group.sessions.length > 0)
}

function clock(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 会话列表中的时间：一小时内为相对时间，今天和昨天为时刻（分组标题已经说了是哪天），更早的为日期 */
export function formatSessionTime(timestamp: number, now = Date.now()): string {
  const diff = now - timestamp
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  const date = new Date(timestamp)
  if (startOfDay(timestamp) >= startOfDay(now) - DAY) return clock(date)
  if (date.getFullYear() === new Date(now).getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}
