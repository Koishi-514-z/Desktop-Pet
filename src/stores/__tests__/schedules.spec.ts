import type { Schedule } from '@/schedules/model'
import type { DueSchedule } from '@/stores/schedules'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { buildRule } from '@/schedules/model'
import { useSchedulesStore } from '@/stores/schedules'

const at = (text: string) => new Date(text.replace(' ', 'T')).getTime()
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const daily = (time: string) => buildRule({ repeat: 'daily', time })
const saved = (overrides: Partial<Schedule>): Schedule => ({
  id: 's1', title: '整理新闻', prompt: '整理今天的新闻', rule: daily('09:00'), enabled: true, nextAt: at('2026-12-12 09:00'), createdAt: 0, updatedAt: 0, ...overrides,
})

function setup(stored: Schedule[] = []) {
  if (stored.length) localStorage.setItem('schedules/items', JSON.stringify(stored))
  const store = useSchedulesStore()
  const due: DueSchedule[] = []
  store.onDue((item) => due.push(item))
  return { store, due }
}

describe('定时任务的计时', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.useFakeTimers({ now: at('2026-12-12 08:00') })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('到时间时通知一次，算好下一次；重复的继续，只做一次的停用', async () => {
    const { store, due } = setup()
    const news = store.create({ title: ' 整理新闻 ', prompt: '整理今天的新闻', rule: daily('09:00') })
    const once = store.create({ title: '查航班', prompt: '查一下航班', rule: buildRule({ repeat: 'once', at: '2026-12-12 09:30' }) })
    expect(news).toMatchObject({ title: '整理新闻', enabled: true, nextAt: at('2026-12-12 09:00') })
    expect(store.sorted.map((item) => item.title)).toEqual(['整理新闻', '查航班'])

    await vi.advanceTimersByTimeAsync(HOUR - 1000)
    expect(due).toEqual([])
    await vi.advanceTimersByTimeAsync(1000)
    expect(due).toHaveLength(1)
    expect(due[0]).toMatchObject({ manual: false, schedule: { id: news.id } })
    expect(due[0]!.lateFrom).toBeUndefined()
    expect(store.find(news.id)).toMatchObject({ enabled: true, nextAt: at('2026-12-13 09:00') })

    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    expect(due.map((item) => item.schedule.id)).toEqual([news.id, once.id])
    expect(store.find(once.id)).toMatchObject({ enabled: false, nextAt: null })

    await vi.advanceTimersByTimeAsync(24 * HOUR)
    expect(due.map((item) => item.schedule.id)).toEqual([news.id, once.id, news.id])
  })

  it('错过的：12 小时以内启动后补做最近的一次，更久的只记下错过了', async () => {
    const { store, due } = setup([
      // 前几天应用也没有开：只补今天 7 点的这一次
      saved({ id: 'recent', rule: daily('07:00'), nextAt: at('2026-12-09 07:00') }),
      saved({ id: 'old', rule: buildRule({ repeat: 'once', at: '2026-12-11 12:00' }), nextAt: at('2026-12-11 12:00') }),
      saved({ id: 'off', enabled: false, nextAt: null }),
    ])
    // 启动后先等会话加载、Agent 进程连上
    await vi.advanceTimersByTimeAsync(29_000)
    expect(due).toEqual([])
    await vi.advanceTimersByTimeAsync(1000)
    expect(due.map((item) => [item.schedule.id, item.lateFrom])).toEqual([['recent', at('2026-12-12 07:00')]])
    expect(store.find('recent')!.nextAt).toBe(at('2026-12-13 07:00'))
    expect(store.find('old')).toMatchObject({ enabled: false, nextAt: null, lastRun: { status: 'missed', at: at('2026-12-11 12:00') } })
    expect(store.find('off')!.lastRun).toBeUndefined()
  })

  it('电脑睡眠后醒来：计时器停过，按现在的时间补做', async () => {
    const { store, due } = setup()
    store.create({ title: '整理新闻', prompt: '整理', rule: daily('09:00') })
    await vi.advanceTimersByTimeAsync(MINUTE)
    vi.setSystemTime(at('2026-12-12 10:00'))
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(due).toHaveLength(1)
    expect(due[0]!.lateFrom).toBe(at('2026-12-12 09:00'))
  })

  it('停用、改时间、重新启用、删除', async () => {
    const { store, due } = setup()
    const { id } = store.create({ title: '整理新闻', prompt: '整理', rule: daily('09:00') })
    expect(store.update(id, { enabled: false })).toMatchObject({ enabled: false, nextAt: null })
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(due).toEqual([])

    // 只改内容时不影响是否启用；改了时间就是要接着用
    expect(store.update(id, { prompt: '整理五条', rule: daily('09:00') })).toMatchObject({ prompt: '整理五条', enabled: false, nextAt: null })
    expect(store.update(id, { rule: daily('11:00') })).toMatchObject({ enabled: true, nextAt: at('2026-12-12 11:00') })
    expect(() => store.update(id, { rule: buildRule({ repeat: 'once', at: '2026-12-12 09:00' }) })).toThrow('已经过去')
    expect(() => store.update(id, { title: ' ' })).toThrow('不能为空')
    expect(store.find(id)).toMatchObject({ title: '整理新闻', nextAt: at('2026-12-12 11:00') })

    expect(store.remove([id]).map((item) => item.id)).toEqual([id])
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(due).toEqual([])
    expect(() => store.create({ title: '查', prompt: '查', rule: buildRule({ repeat: 'once', at: '2026-12-12 09:00' }) })).toThrow('已经过去')
  })

  it('立即运行不影响之后的时间；运行的情况与结果保存下来，没有做完的标为中断', async () => {
    const { store, due } = setup()
    const { id, nextAt } = store.create({ title: '整理新闻', prompt: '整理', rule: daily('09:00') })
    store.runNow(id)
    expect(due).toMatchObject([{ manual: true, schedule: { id } }])
    expect(store.find(id)!.nextAt).toBe(nextAt)

    store.recordRun(id, { at: 1, status: 'done' }, '五条新闻')
    store.recordRun(id, { at: 2, status: 'running' })
    expect(store.find(id)).toMatchObject({ lastRun: { at: 2, status: 'running' }, lastResult: { at: 1, summary: '五条新闻' } })
    store.markInterrupted(() => true)
    expect(store.find(id)!.lastRun!.status).toBe('running')
    store.markInterrupted(() => false)
    expect(store.find(id)!.lastRun!.status).toBe('lost')
    await nextTick()
    expect(JSON.parse(localStorage.getItem('schedules/items')!)).toMatchObject([{ id, lastRun: { status: 'lost' } }])
  })
})
