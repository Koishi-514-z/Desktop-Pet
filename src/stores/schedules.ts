import type { Schedule, ScheduleInput, SchedulePatch, ScheduleRun } from '@/schedules/model'
import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed } from 'vue'
import { truncate } from '@/agent/utils'
import { latestRunAt, nextRunAt } from '@/schedules/model'

/** 到了时间、要开始运行的一次 */
export interface DueSchedule {
  schedule: Schedule
  /** 补做错过的一次时，原定的时间 */
  lateFrom?: number
  /** 用户点了「立即运行」，不是到了时间 */
  manual: boolean
}

// 启动后过一会儿才开始检查：等会话加载完、Agent 进程与 MCP 服务器连上、上次没有做完的任务接回来（见 chat.ts 的 RECOVERY_WAIT）
const STARTUP_DELAY = 30 * 1000
// 最多隔多久检查一次。不直接等到下一次的时间：电脑睡眠、改了系统时间时计时器不准
const CHECK_INTERVAL = 60 * 1000
// 晚了这么久才开始的，算作补做错过的一次
const LATE_THRESHOLD = 2 * 60 * 1000
// 错过了多久以内还补做：再久就不合时宜了（如早上的新闻到第二天才整理），等下一次
const CATCH_UP_WINDOW = 12 * 60 * 60 * 1000
// 留给下一次运行对照的结果的长度
const RESULT_LENGTH = 2000

function createScheduleId(): string {
  return `schedule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function requireText(value: string, label: string): string {
  const text = value.trim()
  if (!text) throw new Error(`${label}不能为空`)
  return text
}

// 定时任务：保存在本地，到时间时通知订阅方（由 chat store 在后台运行，见 src/schedules/model.ts）
export const useSchedulesStore = defineStore('schedules', () => {
  const schedules = useLocalStorage<Schedule[]>('schedules/items', [])
  const onDueHooks: ((due: DueSchedule) => void)[] = []

  // 快要运行的在前，不会再运行的在最后
  const sorted = computed(() => [...schedules.value].sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity) || b.createdAt - a.createdAt))

  function find(id: string): Schedule | undefined {
    return schedules.value.find((item) => item.id === id)
  }

  function get(id: string): Schedule {
    const schedule = find(id)
    if (!schedule) throw new Error(`找不到 id 为 ${id} 的定时任务`)
    return schedule
  }

  function patch(id: string, change: Partial<Schedule>) {
    schedules.value = schedules.value.map((item) => (item.id === id ? { ...item, ...change } : item))
  }

  // ===== 管理 =====

  function create(input: ScheduleInput): Schedule {
    const now = Date.now()
    const nextAt = nextRunAt(input.rule, now)
    if (nextAt === null) throw new Error('运行的时间已经过去了')
    const schedule: Schedule = {
      id: createScheduleId(),
      title: requireText(input.title, '定时任务的名称'),
      prompt: requireText(input.prompt, '要做的事'),
      rule: input.rule,
      enabled: true,
      nextAt,
      createdAt: now,
      updatedAt: now,
    }
    schedules.value = [...schedules.value, schedule]
    arm()
    return schedule
  }

  function update(id: string, change: SchedulePatch): Schedule {
    const current = get(id)
    const rule = change.rule ?? current.rule
    const ruleChanged = JSON.stringify(rule) !== JSON.stringify(current.rule)
    // 改了时间的视为要接着用：只做一次的做完后会自动停用，改到以后的时间就是想再做一次
    const enabled = change.enabled ?? (ruleChanged || current.enabled)
    const timingChanged = ruleChanged || enabled !== current.enabled
    const nextAt = !enabled ? null : timingChanged ? nextRunAt(rule, Date.now()) : current.nextAt
    if (enabled && timingChanged && nextAt === null) throw new Error('运行的时间已经过去了，请先改时间')
    patch(id, {
      ...(change.title !== undefined ? { title: requireText(change.title, '定时任务的名称') } : {}),
      ...(change.prompt !== undefined ? { prompt: requireText(change.prompt, '要做的事') } : {}),
      rule,
      enabled,
      nextAt,
      updatedAt: Date.now(),
    })
    arm()
    return get(id)
  }

  /** 删除定时任务，返回删除了的。正在运行的这一次照常做完 */
  function remove(ids: string[]): Schedule[] {
    const removed = schedules.value.filter((item) => ids.includes(item.id))
    schedules.value = schedules.value.filter((item) => !ids.includes(item.id))
    arm()
    return removed
  }

  /** 现在就运行一次，不影响之后的时间 */
  function runNow(id: string) {
    const schedule = get(id)
    onDueHooks.forEach((hook) => hook({ schedule, manual: true }))
  }

  // ===== 运行的记录（由 chat store 更新） =====

  /** 更新最近一次运行的情况；summary 为做成时的结果 */
  function recordRun(id: string, run: ScheduleRun, summary?: string) {
    const result = summary?.trim()
    patch(id, { lastRun: run, ...(result ? { lastResult: { at: run.at, summary: truncate(result, RESULT_LENGTH) } } : {}) })
  }

  function setSession(id: string, sessionId: string) {
    patch(id, { sessionId })
  }

  /** 上次应用关闭前没有做完、这次也没有接回来的运行：标为中断了 */
  function markInterrupted(isActive: (id: string) => boolean) {
    for (const { id, lastRun } of schedules.value) {
      if (lastRun && (lastRun.status === 'waiting' || lastRun.status === 'running') && !isActive(id)) patch(id, { lastRun: { ...lastRun, status: 'lost' } })
    }
  }

  // ===== 计时 =====

  let started = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function arm() {
    clearTimeout(timer)
    if (!started) return
    const next = Math.min(...schedules.value.map((item) => item.nextAt ?? Infinity))
    if (next === Infinity) return
    timer = setTimeout(check, Math.min(Math.max(next - Date.now(), 0), CHECK_INTERVAL))
  }

  function check() {
    const now = Date.now()
    for (const schedule of schedules.value.filter((item) => item.enabled && item.nextAt !== null && item.nextAt <= now)) {
      const { id, rule } = schedule
      const dueAt = latestRunAt(rule, schedule.nextAt!, now)
      // 先算好下一次再运行：运行中应用崩溃时，重启后不会反复运行同一次
      const nextAt = nextRunAt(rule, now)
      patch(id, { nextAt, enabled: nextAt !== null })
      const lateness = now - dueAt
      if (lateness > CATCH_UP_WINDOW) {
        patch(id, { lastRun: { at: dueAt, status: 'missed' } })
        continue
      }
      onDueHooks.forEach((hook) => hook({ schedule: get(id), manual: false, ...(lateness > LATE_THRESHOLD ? { lateFrom: dueAt } : {}) }))
    }
    arm()
  }

  setTimeout(() => {
    started = true
    check()
  }, STARTUP_DELAY)

  function onDue(hook: (due: DueSchedule) => void) {
    onDueHooks.push(hook)
  }

  return {
    schedules,
    sorted,
    find,
    create,
    update,
    remove,
    runNow,
    recordRun,
    setSession,
    markInterrupted,
    onDue,
  }
})
