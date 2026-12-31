import type { BackgroundTaskInfo } from '@/agent/host'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

/** 后台任务在界面上显示的信息 */
export interface BackgroundTask extends BackgroundTaskInfo {
  /** 任务属于哪个会话：汇报时回复到这个会话中 */
  sessionId: string
  /** 结束后保留到用户看过汇报为止（见 remove） */
  status: 'running' | 'done' | 'failed'
}

/** 控制正在进行的任务，由对话（stores/chat.ts）提供 */
export interface BackgroundTaskControls {
  /** 补充要求，返回是否收下了 */
  steer: (text: string) => boolean
  stop: () => void
}

/**
 * 正在后台进行的 Agent 任务。任务的运行与汇报在 stores/chat.ts 中，这里只登记有哪些任务、进度与怎么控制它们，
 * 供任务栏、主动交互与「后台任务」技能（经由 src/host）使用
 */
export const useBackgroundTasksStore = defineStore('background-tasks', () => {
  const tasks = ref<BackgroundTask[]>([])
  const controls = new Map<string, BackgroundTaskControls>()
  const running = computed(() => tasks.value.filter((task) => task.status === 'running'))

  function add(task: Omit<BackgroundTask, 'status'>, control: BackgroundTaskControls) {
    controls.set(task.id, control)
    tasks.value = [...tasks.value.filter((item) => item.id !== task.id), { ...task, status: 'running' }]
  }

  function setProgress(id: string, progress: string) {
    const task = tasks.value.find((item) => item.id === id)
    if (task) task.progress = progress
  }

  /** 任务有了结果，等着汇报：不能再补充或停止 */
  function finish(id: string, status: 'done' | 'failed') {
    controls.delete(id)
    const task = tasks.value.find((item) => item.id === id)
    if (task) Object.assign(task, { status, steerable: false })
  }

  function remove(id: string) {
    controls.delete(id)
    tasks.value = tasks.value.filter((item) => item.id !== id)
  }

  /** 给正在进行的任务补充要求，返回是否收下了 */
  function steer(id: string, text: string): boolean {
    return controls.get(id)?.steer(text) ?? false
  }

  /** 停止正在进行的任务，返回是否有这个任务 */
  function stop(id: string): boolean {
    const control = controls.get(id)
    control?.stop()
    return !!control
  }

  return { tasks, running, add, setProgress, finish, remove, steer, stop }
})
