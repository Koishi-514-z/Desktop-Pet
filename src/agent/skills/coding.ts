import type { Skill } from '@/agent/types'
import { tool } from 'ai'
import { z } from 'zod'

/**
 * 编程：把编程任务交给编程工具（OpenCode，通过 ACP 驱动）在授权的项目文件夹中完成。
 *
 * 这里只有技能的说明与工具的参数（界面用来显示技能、识别工具）；工具的执行在 Agent 进程中
 * （sidecar/coding/skill.ts），在界面中运行 Agent 时不可用（sidecarOnly）
 */

export const CODING_SKILL_ID = 'coding'
export const RUN_CODING_TASK_TOOL = 'run_coding_task'
export const CONTINUE_CODING_TASK_TOOL = 'continue_coding_task'

export const runCodingTaskInput = z.object({
  folder: z.string().min(1).describe('项目文件夹：完整路径，或以授权文件夹的名称开头（如「项目/desktop-pet」）'),
  task: z.string().min(1).describe('交给编程工具的任务。编程工具看不到对话，要写清楚：背景、要做什么、怎样算完成（如某个测试通过）、有哪些限制'),
})

export const continueCodingTaskInput = z.object({
  task_id: z.string().min(1).describe('之前 run_coding_task 返回的 task_id'),
  task: z.string().min(1).describe('接下来要做什么：编程工具记得这个任务之前做过的事，不用重复背景'),
})

const RUN_DESCRIPTION = '让编程工具（OpenCode）在项目文件夹中完成一个编程任务：它会阅读代码、修改文件、运行命令（改文件与运行命令前会请求用户许可），完成后返回它的说明与改动的文件。可能需要几分钟'
const CONTINUE_DESCRIPTION = '在之前的编程任务中继续：如根据用户的反馈再修改、修复刚才没通过的测试'

export const codingSkill: Skill = {
  id: CODING_SKILL_ID,
  name: '编程',
  description: '交给编程工具（OpenCode）在授权的项目文件夹中完成编程任务：修复 bug、实现功能、重构、写测试、运行构建与测试、解释代码库的结构。需要在电脑上安装 OpenCode。',
  examples: ['帮我修一下 desktop-pet 项目里失败的测试', '在项目里加一个导出 CSV 的功能', '给这个项目写单元测试', '看看这个仓库的代码是怎么组织的'],
  instructions: ({ host }) => {
    const roots = host.files.roots()
    const folders = roots.length
      ? roots.map((root) => `- ${root.name}：${root.path}`).join('\n')
      : '（还没有授权任何文件夹：请用户先在设置中授权项目所在的文件夹）'
    return `- 用 ${RUN_CODING_TASK_TOOL} 把编程任务交给编程工具。它看不到对话：task 要写清楚背景、目标、怎样算完成、有哪些限制；用户提到的文件、报错信息原样写进去。
- 项目文件夹必须在授权的文件夹中：
${folders}
- 编程工具改文件、运行命令前会请求用户许可；用户拒绝后它会停下来，结果的 rejected 中列出被拒绝的操作，总结时如实说明。
- 用户要在刚才的基础上修改、追问刚才的任务时，用 ${CONTINUE_CODING_TASK_TOOL}（task_id 用之前返回的），不要重新开始。
- 同一个项目中已经有编程任务在后台进行时（对话中会注明），不要再开一个，免得互相改乱：告诉用户等它做完，或者给它补充要求。
- 结果中的 reply 是编程工具自己的说明，changed_files 是改动的文件。向用户总结时说清改了什么、测试或构建是否通过；不要声称做了编程工具没有做的事。
- 代码项目中的修改都交给编程工具，不要自己用写文件、运行脚本的工具改代码。`
  },
  tools: {
    [RUN_CODING_TASK_TOOL]: tool({ description: RUN_DESCRIPTION, inputSchema: runCodingTaskInput }),
    [CONTINUE_CODING_TASK_TOOL]: tool({ description: CONTINUE_DESCRIPTION, inputSchema: continueCodingTaskInput }),
  },
  sidecarOnly: true,
  longTools: [RUN_CODING_TASK_TOOL, CONTINUE_CODING_TASK_TOOL],
}

/** 编程工具的许可类型（见 sidecar/coding/skill.ts 的 toPermissionRequest）→ 设置中显示的文字 */
export function codingPermissionLabel(kind: string): string {
  if (kind === 'coding:edit') return '修改项目中的文件'
  if (kind === 'coding:fetch') return '访问网页'
  if (kind.startsWith('coding:execute:')) return `运行 ${kind.slice('coding:execute:'.length)} 命令`
  return kind
}

/** Agent 进程中的工具：在这里的定义上加上执行 */
export const codingToolDescriptions = {
  [RUN_CODING_TASK_TOOL]: RUN_DESCRIPTION,
  [CONTINUE_CODING_TASK_TOOL]: CONTINUE_DESCRIPTION,
} as const
