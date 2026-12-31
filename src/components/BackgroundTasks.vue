<script setup lang="ts">
import type { BackgroundTask } from '@/stores/background-tasks'
import { useIntervalFn } from '@vueuse/core'
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { formatDuration } from '@/agent/utils'
import { useBackgroundTasksStore } from '@/stores/background-tasks'
import { useChatStore } from '@/stores/chat'

// 输入框上方的任务栏：正在后台进行的任务（进度、用时），可以补充要求或停止；
// 在其他会话中做完的也留在这里，点一下去看汇报
const tasksStore = useBackgroundTasksStore()
const chatStore = useChatStore()

// ===== 进度与用时 =====

const now = ref(Date.now())
const clock = useIntervalFn(() => (now.value = Date.now()), 1000, { immediate: false, immediateCallback: true })
watch(() => tasksStore.running.length > 0, (running) => (running ? clock.resume() : clock.pause()), { immediate: true })

function statusText(task: BackgroundTask): string {
  if (task.status !== 'running') return task.status === 'done' ? '做完了' : '没有做成'
  const waiting = [chatStore.pendingPermission, chatStore.pendingQuestion].some((request) => request?.task?.id === task.id)
  if (waiting) return '等你回应'
  return adjusted.value === task.id ? '已经补充，这一步做完后会照着调整' : task.progress || '正在进行'
}

// ===== 补充要求 =====

// 正在补充的任务
const adjusting = ref('')
const adjustment = ref('')
const adjustmentInputRef = ref<HTMLInputElement[]>([])
// 刚补充过的任务，短暂显示提示
const adjusted = ref('')
let adjustedTimer: ReturnType<typeof setTimeout> | undefined

function toggleAdjust(task: BackgroundTask) {
  adjusting.value = adjusting.value === task.id ? '' : task.id
  adjustment.value = ''
  if (adjusting.value) nextTick(() => adjustmentInputRef.value[0]?.focus())
}

function submitAdjustment(task: BackgroundTask) {
  if (!tasksStore.steer(task.id, adjustment.value)) return
  adjusting.value = ''
  adjusted.value = task.id
  clearTimeout(adjustedTimer)
  adjustedTimer = setTimeout(() => (adjusted.value = ''), 4000)
}

// ===== 停止（需要二次确认：已经做的部分不能恢复） =====

const confirmingStop = ref('')
let confirmTimer: ReturnType<typeof setTimeout> | undefined

function handleStop(task: BackgroundTask) {
  clearTimeout(confirmTimer)
  if (confirmingStop.value !== task.id) {
    confirmingStop.value = task.id
    confirmTimer = setTimeout(() => (confirmingStop.value = ''), 3000)
    return
  }
  confirmingStop.value = ''
  tasksStore.stop(task.id)
}

onBeforeUnmount(() => {
  clearTimeout(adjustedTimer)
  clearTimeout(confirmTimer)
})

// ===== 所在的会话 =====

/** 任务在其他会话中时，会话的标题 */
function otherSession(task: BackgroundTask): string {
  if (task.sessionId === chatStore.currentSessionId) return ''
  return chatStore.sessions.find((session) => session.id === task.sessionId)?.title ?? ''
}
</script>

<template>
  <ul v-if="tasksStore.tasks.length" class="background-tasks" aria-label="后台任务">
    <li v-for="task in tasksStore.tasks" :key="task.id" class="task" :class="task.status">
      <div class="task-row">
        <i class="task-status" aria-hidden="true" />
        <component
          :is="otherSession(task) ? 'button' : 'div'"
          class="task-main"
          :title="otherSession(task) ? `去「${otherSession(task)}」中查看` : task.title"
          v-bind="otherSession(task) ? { type: 'button' } : {}"
          @click="chatStore.switchSession(task.sessionId)"
        >
          <span class="task-title">{{ task.title }}</span>
          <span class="task-progress">
            {{ statusText(task) }}<template v-if="task.status === 'running'"> · {{ formatDuration(Math.max(now - task.startedAt, 0)) }}</template>
          </span>
        </component>
        <template v-if="task.status === 'running'">
          <button v-if="task.steerable" class="task-button" :class="{ active: adjusting === task.id }" type="button" title="补充或修改要求" @click="toggleAdjust(task)">
            补充
          </button>
          <button class="task-button stop" :class="{ active: confirmingStop === task.id }" type="button" title="停止这个任务，已经做的部分不会汇报" @click="handleStop(task)">
            {{ confirmingStop === task.id ? '确认停止？' : '停止' }}
          </button>
        </template>
        <button v-else-if="otherSession(task)" class="task-button" type="button" @click="chatStore.switchSession(task.sessionId)">查看</button>
      </div>
      <form v-if="adjusting === task.id && task.status === 'running'" class="task-adjust" @submit.prevent="submitAdjustment(task)">
        <input
          ref="adjustmentInputRef"
          v-model="adjustment"
          class="task-field"
          placeholder="补充或修改要求…"
          @keydown.esc.stop="adjusting = ''"
        />
        <button class="task-button primary" type="submit" :disabled="!adjustment.trim()">发送</button>
      </form>
    </li>
  </ul>
</template>

<style scoped src="../css/BackgroundTasks.css"></style>
