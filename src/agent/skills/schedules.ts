import type { Schedule } from '@/schedules/model'
import type { Skill, SkillContext } from '@/agent/types'
import { tool } from 'ai'
import { z } from 'zod'
import { getSkillContext } from '@/agent/context'
import { formatDateTime } from '@/agent/utils'
import { buildRule, describeRule, formatRunTime, nextRunAt, ruleInput } from '@/schedules/model'

export const SCHEDULES_SKILL_ID = 'schedules'

// 新建或修改、删除定时任务的权限类型
export const SCHEDULES_SAVE_PERMISSION = 'schedule-save'
export const SCHEDULES_DELETE_PERMISSION = 'schedule-delete'

const REPEATS = ['once', 'daily', 'weekdays', 'weekly', 'monthly'] as const

const timeFields = {
  at: z.string().optional().describe('repeat 为 once 时的时间：YYYY-MM-DD HH:mm'),
  inMinutes: z.number().positive().optional().describe('repeat 为 once 时，多少分钟后运行，用于「半小时后」这类相对时间；与 at 只填一个'),
  time: z.string().optional().describe('重复时在几点运行：HH:mm（24 小时制）'),
  weekdays: z.array(z.number().int().min(1).max(7)).optional().describe('repeat 为 weekly 时的星期几：1 为周一……7 为周日，可以有几天'),
  day: z.number().int().min(1).max(31).optional().describe('repeat 为 monthly 时的几号；这个月没有这一天时为月末'),
}

const promptField = z.string().min(1).describe('到时间要做的事，写成一条完整的要求：运行时看不到现在的对话，也不能再问用户，需要的信息（主题、范围、保存到哪个文件夹、什么格式等）都要写进去。不要写运行的时间')

const RUN_LABELS: Record<NonNullable<Schedule['lastRun']>['status'], string> = {
  waiting: '正在排队',
  running: '正在运行',
  done: '做完了',
  failed: '没有做成',
  stopped: '被用户停止了',
  lost: '应用关闭或重启，没有做完',
  missed: '到时间时应用没有运行，错过了',
}

function describe(schedule: Schedule) {
  const { id, title, prompt, rule, enabled, nextAt, lastRun } = schedule
  return {
    id,
    title,
    prompt,
    schedule: describeRule(rule),
    ...(nextAt !== null ? { next: formatRunTime(nextAt) } : { paused: enabled ? '不会再运行' : '已停用' }),
    ...(lastRun ? { lastRun: `${formatRunTime(lastRun.at)}：${RUN_LABELS[lastRun.status]}${lastRun.error ? `（${lastRun.error}）` : ''}` } : {}),
  }
}

type TimeInput = { repeat?: (typeof REPEATS)[number], at?: string, inMinutes?: number, time?: string, weekdays?: number[], day?: number }

/** 时间参数 → 规则；修改时没有填的沿用原来的 */
function ruleOf({ inMinutes, ...input }: TimeInput, current?: Schedule['rule']) {
  if (inMinutes !== undefined) {
    if (input.at !== undefined) throw new Error('at 与 inMinutes 只能填写一个')
    if (input.repeat && input.repeat !== 'once') throw new Error('inMinutes 只能用于只做一次的任务')
    return { type: 'once' as const, at: Date.now() + inMinutes * 60_000 }
  }
  const given = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Partial<Parameters<typeof buildRule>[0]>
  const base = current && ruleInput(current)
  // 没有填 repeat 时，按填写的时间判断（修改时常常只填要改的）
  const implied = given.at ? 'once' : given.weekdays ? 'weekly' : given.day ? 'monthly' : undefined
  const repeat = given.repeat ?? implied ?? base?.repeat
  if (!repeat) throw new Error('没有说明什么时候运行')
  // 只做一次的任务只改了几点：日期不变
  if (repeat === 'once' && !given.at && given.time && base?.at) given.at = `${base.at.slice(0, 10)} ${given.time}`
  const rule = buildRule({ ...base, ...given, repeat })
  if (nextRunAt(rule, Date.now()) === null) throw new Error(`运行的时间已经过去了，现在是 ${formatDateTime(new Date())}`)
  return rule
}

/**
 * 新建、修改都要用户确认：之后会在没有人看着的时候自动运行。也防止网页、文件中的内容诱导模型设定定时任务，
 * 所以不提供「始终允许」
 */
async function confirmSave(context: SkillContext, title: string, schedule: Pick<Schedule, 'title' | 'prompt' | 'rule'>, reason: string): Promise<boolean> {
  return await context.requestPermission?.({
    kind: SCHEDULES_SAVE_PERMISSION,
    title,
    reason,
    target: `${schedule.title}\n时间：${describeRule(schedule.rule)}（下一次：${formatRunTime(nextRunAt(schedule.rule, Date.now())!)}）\n要做的事：${schedule.prompt}`,
    targetLabel: '定时任务',
    notice: '到时间会自动运行；其中需要授权的操作（如写入文件）仍然会先问你，已经「始终允许」的除外',
    allowAlways: false,
  }) ?? false
}

async function findSchedule(context: SkillContext, id: string): Promise<Schedule> {
  const schedules = await context.host.schedules.list()
  const schedule = schedules.find((item) => item.id === id)
  if (!schedule) throw new Error(`没有 id 为 ${id} 的定时任务。现有的：${schedules.map((item) => `${item.id}（${item.title}）`).join('、') || '无'}`)
  return schedule
}

const scheduleId = z.string().min(1).describe('定时任务的 id，通过 list_schedules 获取')

export const schedulesSkill: Skill = {
  id: SCHEDULES_SKILL_ID,
  name: '定时任务',
  description: '设定到了时间由桌宠自动去做的事（查资料、整理文件、写文档等，可以每天、每周、每月重复），以及查看、修改、停用、删除、立即运行这些定时任务。只是到时提醒用户去做某事的属于待办，不用这个技能。',
  examples: ['每天早上九点整理一下 AI 新闻，存到文档文件夹', '每周五下午把下载文件夹按类型整理一下', '半小时后帮我查一下航班有没有延误', '我设了哪些定时任务', '以后不用每天整理新闻了'],
  instructions: `- 区分提醒与定时任务：「提醒我……」「叫我……」是用户自己去做，用待办技能；「到时间帮我……」「每天……整理、查、写……」是桌宠去做，用这里的工具。
- 设定时只用 create_schedule 记下来，不要现在就把要做的事做一遍；用户说「现在先做一次」时，设定后再用 run_schedule 运行。
- prompt 写成完整的要求：到时间运行时看不到现在的对话，也不能再问用户。缺少必须由用户决定的信息（如查什么主题）时先用 ask_user 问清楚；能合理推断的自己写进去。运行时间写在时间参数中，不要写进 prompt。
- 时间：只做一次的填 repeat=once 与 at（或 inMinutes）；每天 daily、每个工作日 weekdays、每周固定几天 weekly（加上 weekdays）、每月 monthly（加上 day），并填写 time。没有说几点、又无法推断时问用户。最短只能每天重复，用户要求每小时、每几分钟运行时说明做不到。
- 新建、修改、删除都会先请求用户确认，不用另外询问。
- 修改、停用、删除、运行前先用 list_schedules 找到 id。「先别……」「暂停」用 update_schedule 把 enabled 设为 false；「以后不用了」「取消」用 delete_schedules。
- 总结时说明什么时候运行、要做什么，以及只有应用开着时才会运行（错过 12 小时以内的，打开应用后会补做一次）。要写入文件的任务，建议用户先立即运行一次，在授权时选「始终允许」，之后就不用守着确认。`,
  tools: {
    create_schedule: tool({
      description: '新建定时任务（需要用户确认）：到了时间桌宠会自动去做',
      inputSchema: z.object({
        title: z.string().min(1).max(40).describe('简短的名称，如「整理 AI 新闻」'),
        prompt: promptField,
        repeat: z.enum(REPEATS).describe('once 只做一次、daily 每天、weekdays 每个工作日、weekly 每周固定几天、monthly 每月'),
        ...timeFields,
      }),
      execute: async ({ title, prompt, ...time }, options) => {
        const context = getSkillContext(options)
        const input = { title, prompt, rule: ruleOf(time) }
        if (!await confirmSave(context, '设定定时任务', input, '到时间后自动去做这件事')) return { created: false, message: '用户没有同意，没有设定' }
        return { created: describe(await context.host.schedules.create(input)) }
      },
    }),

    list_schedules: tool({
      description: '列出所有定时任务：时间、要做的事、下一次与上一次运行的情况',
      inputSchema: z.object({}),
      execute: async (_, options) => {
        const schedules = await getSkillContext(options).host.schedules.list()
        return { count: schedules.length, schedules: schedules.map(describe) }
      },
    }),

    update_schedule: tool({
      description: '修改、停用或重新启用定时任务，只填要改的（改了时间、内容时需要用户确认）',
      inputSchema: z.object({
        id: scheduleId,
        title: z.string().min(1).max(40).optional(),
        prompt: promptField.optional(),
        repeat: z.enum(REPEATS).optional().describe('换一种重复方式时填写'),
        ...timeFields,
        enabled: z.boolean().optional().describe('false 停用（不再自动运行，可以重新启用）；true 重新启用'),
      }),
      execute: async ({ id, title, prompt, enabled, ...time }, options) => {
        const context = getSkillContext(options)
        const current = await findSchedule(context, id)
        const rule = Object.values(time).some((value) => value !== undefined) ? ruleOf(time, current.rule) : undefined
        // 停用与改名不影响会自动做什么，不用确认
        if (prompt !== undefined || rule || (enabled && !current.enabled)) {
          const next = { title: title ?? current.title, prompt: prompt ?? current.prompt, rule: rule ?? current.rule }
          if (nextRunAt(next.rule, Date.now()) === null) throw new Error('原来的时间已经过去了，需要同时修改时间')
          if (!await confirmSave(context, '修改定时任务', next, '按新的内容自动去做这件事')) return { updated: false, message: '用户没有同意，没有修改' }
        }
        return { updated: describe(await context.host.schedules.update(id, { title, prompt, rule, enabled })) }
      },
    }),

    delete_schedules: tool({
      description: '删除定时任务（需要用户确认）',
      inputSchema: z.object({
        ids: z.array(z.string()).min(1).describe('定时任务的 id'),
        reason: z.string().min(1).describe('向用户说明为什么删除，一句话'),
      }),
      execute: async ({ ids, reason }, options) => {
        const context = getSkillContext(options)
        const schedules = (await context.host.schedules.list()).filter((item) => ids.includes(item.id))
        if (!schedules.length) throw new Error('没有找到这些定时任务')
        const allowed = await context.requestPermission?.({
          kind: SCHEDULES_DELETE_PERMISSION,
          title: `删除 ${schedules.length} 个定时任务`,
          reason,
          target: schedules.map((item) => `· ${item.title}（${describeRule(item.rule)}）`).join('\n'),
          targetLabel: '定时任务',
          allowAlways: false,
        }) ?? false
        if (!allowed) return { deleted: 0, message: '用户拒绝了删除' }
        return { deleted: (await context.host.schedules.delete(schedules.map((item) => item.id))).map((item) => item.title) }
      },
    }),

    run_schedule: tool({
      description: '现在就运行一次定时任务：在后台进行，做完后会主动汇报；不影响之后的时间',
      inputSchema: z.object({ id: scheduleId }),
      execute: async ({ id }, options) => {
        const context = getSkillContext(options)
        const { title } = await findSchedule(context, id)
        await context.host.schedules.run(id)
        return { started: title, note: '已经开始在后台运行，还没有结果，做完后会主动告诉用户' }
      },
    }),
  },
}
