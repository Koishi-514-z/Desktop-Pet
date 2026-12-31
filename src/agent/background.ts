import type { BackgroundTaskInfo } from '@/agent/host'
import { formatDuration } from '@/agent/utils'

/**
 * 后台任务：要运行很久的任务（如深度研究、编程任务）转到后台，用户接着聊天，做完后桌宠主动汇报。
 * 这里是任务的状态，以及告诉模型「哪些事正在后台做」的说明；任务本身由界面管理（见 stores/chat.ts）
 */

/** lost：应用关闭或 Agent 进程重启，任务没有做完就中断了 */
export type BackgroundStatus = 'running' | 'done' | 'failed' | 'stopped' | 'lost'

/** 保存在回复上的记录：这一轮的任务转到了后台 */
export interface BackgroundRecord {
  id: string
  title: string
  status: BackgroundStatus
  startedAt: number
  endedAt?: number
}

/** 一行说明：做的是什么、做了多久、进度 */
export function describeBackgroundTask(task: Pick<BackgroundTaskInfo, 'title' | 'startedAt' | 'progress'>, now = Date.now()): string {
  return `「${task.title}」：已经做了 ${formatDuration(Math.max(now - task.startedAt, 0))}${task.progress ? `，目前的进度：${task.progress}` : ''}`
}

const STATUS_NOTES: Record<BackgroundStatus, string> = {
  running: '正在后台进行，还没有结果',
  done: '已经在后台做完，结果见之后的汇报',
  failed: '在后台没有做成，原因见之后的汇报',
  stopped: '被用户停止了，没有做完',
  lost: '因为应用关闭或重启中断了，没有做完',
}

/** 附在转到后台的那条回复后面，交给意图识别与工具执行阶段：这件事做到哪里了，免得重复去做 */
export function backgroundNote(record: BackgroundRecord): string {
  return `【系统自动附加】「${record.title}」这件事${STATUS_NOTES[record.status]}。`
}

/** 任务刚转到后台：让桌宠先答应下来。附在这一轮的参考信息中 */
export function buildHandoffPrompt(title: string, progress: string): string {
  return `# 这件事需要一些时间
用户的请求「${title}」你已经开始做了${progress ? `（目前的进度：${progress}）` : ''}，但要过一会儿才有结果。做完后你会主动告诉用户，这期间可以继续聊别的。

## 回复要求
- 用一两句话告诉用户：已经在做了，弄好了会告诉对方。
- 现在还没有任何结果：不要编造结果、数据，也不要承诺具体要多久。
- 不要提到「后台」「任务」「工具」「技能」这类字眼，就像你自己去做一样。
- 仍然遵守前面的回复格式与情绪标签、动作标签要求。`
}

/**
 * 桌宠正在后台做、以及没有做完就中断了的事，附在每一轮的参考信息中：
 * 用户问起进度时能如实回答，也不会以为已经停掉的事还在做。都没有时返回空字符串
 */
export function buildBackgroundTasksPrompt(running: Pick<BackgroundTaskInfo, 'title' | 'startedAt' | 'progress'>[], ended: BackgroundRecord[] = [], now = Date.now()): string {
  const unfinished = ended.filter((record) => record.status === 'stopped' || record.status === 'lost')
  if (!running.length && !unfinished.length) return ''
  return [
    '# 你正在做的其他事',
    ...(running.length ? [`下面这些事你正在做，还没有结果，做完后会主动告诉用户：\n${running.map((task) => `- ${describeBackgroundTask(task, now)}`).join('\n')}`] : []),
    ...(unfinished.length ? [`下面这些事没有做完，也不会再继续：\n${unfinished.map((record) => `- 「${record.title}」${STATUS_NOTES[record.status]}`).join('\n')}`] : []),
    '用户问起时照实说，不要编造进度与结果；没有问起时不用主动提。',
  ].join('\n\n')
}

/** 后台任务结束，让桌宠主动汇报（见 prompts.ts 的 buildEventMessage） */
export function backgroundReportEvent(title: string, failed: boolean): string {
  return failed
    ? `你之前答应用户去做的「${title}」没有做成。请主动告诉用户怎么回事、需要对方做什么。`
    : `你之前答应用户去做的「${title}」做完了。请主动告诉用户结果。`
}
