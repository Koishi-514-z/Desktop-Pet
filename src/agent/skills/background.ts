import type { BackgroundHost, BackgroundTaskInfo } from '@/agent/host'
import type { Skill } from '@/agent/types'
import { tool } from 'ai'
import { z } from 'zod'
import { describeBackgroundTask } from '@/agent/background'
import { getSkillContext } from '@/agent/context'

export const BACKGROUND_SKILL_ID = 'background'

function taskList(host: { background: Pick<BackgroundHost, 'tasks'> }): string {
  const tasks = host.background.tasks()
  return tasks.length ? tasks.map((task) => `  - ${task.id}：${describeBackgroundTask(task)}`).join('\n') : '  （没有）'
}

/** 按 id 找到正在进行的任务；id 不对时告诉模型有哪些 */
function findTask(background: BackgroundHost, id: string): BackgroundTaskInfo {
  const task = background.tasks().find((item) => item.id === id)
  if (!task) throw new Error(`没有 id 为 ${id} 的后台任务（可能刚刚已经结束）。正在进行的：\n${taskList({ background })}`)
  return task
}

const taskId = z.string().min(1).describe('后台任务的 id，见使用说明中的列表')

/**
 * 用说话管理正在后台进行的任务（如「停掉刚才的调研」）。只在有任务在后台进行时提供，不在设置中列出
 */
export const backgroundSkill: Skill = {
  id: BACKGROUND_SKILL_ID,
  name: '后台任务',
  description: '停止正在后台进行的任务，或者给它补充、修改要求。',
  describe: (host) => `停止正在后台进行的任务，或者给它补充、修改要求；只是问做得怎么样了时不需要这个技能。正在进行的：${host.background.tasks().map((task) => `「${task.title}」`).join('、') || '无'}。`,
  examples: ['停掉刚才的调研', '那个研究重点看一下中文效果', '先别改代码了'],
  instructions: ({ host }) => `- 正在后台进行的任务：
${taskList(host)}
- 用户要停止、取消其中的任务时用 stop_background_task；要补充或修改要求时用 adjust_background_task。用户没有说清楚是哪一个、又有几个任务时，用 ask_user 问一下。
- 补充的要求要等任务当前这一步（如一次深度研究）做完后才会看到，总结时说明这一点。用户的新要求和原来的完全不同（如换了研究的主题）时，停止原来的任务，再重新做一次。
- 停止后，已经做的部分不会再汇报，也不能恢复。只停止用户指明的任务。`,
  tools: {
    stop_background_task: tool({
      description: '停止一个正在后台进行的任务，停止后不能恢复',
      inputSchema: z.object({ id: taskId }),
      execute: async ({ id }, options) => {
        const { background } = getSkillContext(options).host
        const { title } = findTask(background, id)
        await background.stop(id)
        return { stopped: title }
      },
    }),
    adjust_background_task: tool({
      description: '给正在后台进行的任务补充或修改要求，任务在当前这一步做完后会照着调整',
      inputSchema: z.object({
        id: taskId,
        message: z.string().min(1).describe('补充的要求，写完整：任务看不到现在的对话'),
      }),
      execute: async ({ id, message }, options) => {
        const { background } = getSkillContext(options).host
        const { title, steerable } = findTask(background, id)
        if (!steerable) throw new Error(`「${title}」不能补充要求，可以停止它再重新做`)
        await background.steer(id, message)
        return { adjusted: title, note: '任务当前这一步做完后会看到' }
      },
    }),
  },
}
