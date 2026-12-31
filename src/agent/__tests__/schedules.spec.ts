import type { SchedulesHost } from '@/agent/host'
import type { PermissionRequest } from '@/agent/types'
import type { Schedule, ScheduleInput } from '@/schedules/model'
import { MockLanguageModelV3 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeHost } from '@/agent/__tests__/fake-host'
import { executeDirectCall } from '@/agent/executor'
import { builtinSkills } from '@/agent/skills'
import { SCHEDULES_SKILL_ID, schedulesSkill } from '@/agent/skills/schedules'
import { buildRule, nextRunAt } from '@/schedules/model'

const NOW = new Date('2026-12-12T08:00').getTime()

function schedule(overrides: Partial<Schedule> = {}): Schedule {
  const rule = overrides.rule ?? buildRule({ repeat: 'daily', time: '09:00' })
  return { id: 's1', title: '整理新闻', prompt: '整理今天的 AI 新闻', rule, enabled: true, nextAt: nextRunAt(rule, NOW), createdAt: 0, updatedAt: 0, ...overrides }
}

function setup(schedules: Schedule[] = [], allowed = true) {
  const host = {
    list: vi.fn<SchedulesHost['list']>(async () => schedules),
    create: vi.fn<SchedulesHost['create']>(async (input: ScheduleInput) => schedule(input)),
    update: vi.fn<SchedulesHost['update']>(async (_id, patch) => schedule(JSON.parse(JSON.stringify(patch)))),
    delete: vi.fn<SchedulesHost['delete']>(async (ids) => schedules.filter((item) => ids.includes(item.id))),
    run: vi.fn<SchedulesHost['run']>(async () => {}),
  }
  const requestPermission = vi.fn<(request: PermissionRequest) => Promise<boolean>>(async () => allowed)
  const call = async (toolName: string, input: unknown) => {
    const result = await executeDirectCall({
      model: new MockLanguageModelV3(),
      host: createFakeHost({ schedules: host }),
      messages: [{ role: 'user', content: '每天早上九点整理新闻' }],
      skills: [schedulesSkill],
      requestPermission,
    }, { skillId: SCHEDULES_SKILL_ID, toolName, input })
    return result.toolCalls[0]!
  }
  return { host, requestPermission, call }
}

describe('定时任务技能', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('新建前请用户确认时间与内容，不提供「始终允许」', async () => {
    expect(builtinSkills).toContain(schedulesSkill)
    const { host, requestPermission, call } = setup()
    const result = await call('create_schedule', { title: '整理新闻', prompt: '整理今天的 AI 新闻', repeat: 'daily', time: '9:00' })
    expect(requestPermission).toHaveBeenCalledWith(expect.objectContaining({
      allowAlways: false,
      target: '整理新闻\n时间：每天 09:00（下一次：今天 09:00）\n要做的事：整理今天的 AI 新闻',
    }))
    expect(host.create).toHaveBeenCalledWith({ title: '整理新闻', prompt: '整理今天的 AI 新闻', rule: { type: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' } })
    expect(result.output).toMatchObject({ created: { schedule: '每天 09:00', next: '今天 09:00' } })
  })

  it('相对时间；用户不同意、时间有误时不新建', async () => {
    const { host, call } = setup()
    await call('create_schedule', { title: '查航班', prompt: '查一下航班', repeat: 'once', inMinutes: 30 })
    expect(host.create.mock.calls[0]![0].rule).toEqual({ type: 'once', at: NOW + 30 * 60_000 })
    expect((await call('create_schedule', { title: '查航班', prompt: '查', repeat: 'once', at: '2026-12-12 07:00' })).error).toContain('已经过去')
    expect((await call('create_schedule', { title: '查航班', prompt: '查', repeat: 'daily', inMinutes: 30 })).error).toContain('只做一次')
    expect(host.create).toHaveBeenCalledTimes(1)

    const denied = setup([], false)
    expect((await denied.call('create_schedule', { title: '查航班', prompt: '查', repeat: 'daily', time: '09:00' })).output).toMatchObject({ created: false })
    expect(denied.host.create).not.toHaveBeenCalled()
  })

  it('修改：只填要改的，时间与内容要确认，停用与改名不用', async () => {
    const { host, requestPermission, call } = setup([schedule(), schedule({ id: 's2', title: '查航班', rule: buildRule({ repeat: 'once', at: '2026-12-13 09:00' }) })])
    await call('update_schedule', { id: 's1', enabled: false })
    await call('update_schedule', { id: 's1', title: '新闻' })
    expect(requestPermission).not.toHaveBeenCalled()
    expect(host.update).toHaveBeenLastCalledWith('s1', { title: '新闻', prompt: undefined, rule: undefined, enabled: undefined })

    await call('update_schedule', { id: 's1', time: '10:00' })
    expect(host.update.mock.lastCall![1].rule).toMatchObject({ days: [0, 1, 2, 3, 4, 5, 6], time: '10:00' })
    await call('update_schedule', { id: 's1', weekdays: [1, 3] })
    expect(host.update.mock.lastCall![1].rule).toEqual({ type: 'weekly', days: [1, 3], time: '09:00' })
    await call('update_schedule', { id: 's2', time: '10:30' })
    expect(host.update.mock.lastCall![1].rule).toEqual({ type: 'once', at: new Date('2026-12-13T10:30').getTime() })
    expect(requestPermission).toHaveBeenCalledTimes(3)

    expect((await call('update_schedule', { id: 'x', enabled: false })).error).toMatch(/没有 id 为 x 的定时任务。现有的：s1（整理新闻）/)
  })

  it('列出、删除与立即运行', async () => {
    const { host, requestPermission, call } = setup([schedule({ lastRun: { at: NOW - 60_000, status: 'failed', error: '没有配置搜索服务' } }), schedule({ id: 's2', enabled: false, nextAt: null })])
    expect((await call('list_schedules', {})).output).toMatchObject({
      count: 2,
      schedules: [{ id: 's1', next: '今天 09:00', lastRun: '今天 07:59：没有做成（没有配置搜索服务）' }, { id: 's2', paused: '已停用' }],
    })
    expect((await call('run_schedule', { id: 's1' })).output).toMatchObject({ started: '整理新闻' })
    expect(host.run).toHaveBeenCalledWith('s1')
    expect((await call('delete_schedules', { ids: ['s1'], reason: '不需要了' })).output).toEqual({ deleted: ['整理新闻'] })
    expect(requestPermission).toHaveBeenCalledWith(expect.objectContaining({ title: '删除 1 个定时任务', target: '· 整理新闻（每天 09:00）' }))
  })
})
