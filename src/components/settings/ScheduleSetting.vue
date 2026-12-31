<script setup lang="ts">
import type { Schedule, ScheduleInput, ScheduleRunStatus } from '@/schedules/model'
import { useIntervalFn } from '@vueuse/core'
import { computed, onBeforeUnmount, ref } from 'vue'
import { errorMessage } from '@/agent/utils'
import ScheduleForm from '@/components/settings/ScheduleForm.vue'
import { describeRule, formatRunTime } from '@/schedules/model'
import { useAgentStore } from '@/stores/agent'
import { useChatStore } from '@/stores/chat'
import { useSceneStore } from '@/stores/scene'
import { useSchedulesStore } from '@/stores/schedules'

const schedulesStore = useSchedulesStore()
const chatStore = useChatStore()
const agentStore = useAgentStore()
const sceneStore = useSceneStore()

// 让「今天」「明天」随时间更新
const now = ref(new Date())
useIntervalFn(() => (now.value = new Date()), 60_000)

// ===== 概览 =====

const active = computed(() => schedulesStore.sorted.filter((schedule) => schedule.nextAt !== null))
const next = computed(() => active.value[0])

const RUN_STATUS: Record<ScheduleRunStatus, string> = {
  waiting: '正在排队',
  running: '正在运行',
  done: '做完了',
  failed: '没有做成',
  stopped: '已停止',
  lost: '没有做完，应用关闭或重启了',
  missed: '错过了，当时应用没有运行',
}

function isRunning(schedule: Schedule): boolean {
  return schedule.lastRun?.status === 'running' || schedule.lastRun?.status === 'waiting'
}

function lastRunText({ lastRun }: Schedule): string {
  if (!lastRun) return ''
  const status = RUN_STATUS[lastRun.status]
  if (lastRun.status === 'waiting' || lastRun.status === 'running') return status
  return `${formatRunTime(lastRun.at, now.value)} ${status}${lastRun.error ? `：${lastRun.error}` : ''}`
}

// ===== 新建与编辑 =====

// 正在编辑的定时任务的 id；new 为新建
const editing = ref<string | null>(null)

function create(input: ScheduleInput) {
  schedulesStore.create(input)
  editing.value = null
}

function save(schedule: Schedule, input: ScheduleInput) {
  schedulesStore.update(schedule.id, input)
  editing.value = null
}

// ===== 操作 =====

const error = ref('')

function run(action: () => void) {
  try {
    action()
    error.value = ''
  }
  catch (e) {
    error.value = errorMessage(e)
  }
}

function toggle(schedule: Schedule, event: Event) {
  const input = event.target as HTMLInputElement
  run(() => schedulesStore.update(schedule.id, { enabled: input.checked }))
  // 启用失败时（如只做一次的时间已经过去）开关恢复原样
  input.checked = schedulesStore.find(schedule.id)?.enabled ?? false
}

// 删除需要二次确认
const confirmingRemove = ref('')
let confirmTimer: ReturnType<typeof setTimeout> | undefined

function handleRemove(schedule: Schedule) {
  clearTimeout(confirmTimer)
  if (confirmingRemove.value !== schedule.id) {
    confirmingRemove.value = schedule.id
    confirmTimer = setTimeout(() => (confirmingRemove.value = ''), 3000)
    return
  }
  confirmingRemove.value = ''
  schedulesStore.remove([schedule.id])
}

onBeforeUnmount(() => clearTimeout(confirmTimer))

function hasSession(schedule: Schedule): boolean {
  return chatStore.sessions.some((session) => session.id === schedule.sessionId)
}

function openSession(schedule: Schedule) {
  chatStore.switchSession(schedule.sessionId!)
  sceneStore.interactiveAreaState.visible = true
}
</script>

<template>
  <div class="scene-setting task-setting">
    <section class="overview">
      <div class="overview-text">
        <span class="overview-label">定时任务</span>
        <span class="overview-level" :class="{ none: !active.length }">{{ active.length ? `${active.length} 个` : '还没有' }}</span>
        <span class="overview-hint">{{ next ? `下一个：${formatRunTime(next.nextAt!, now)}「${next.title}」` : '也可以直接在对话里说「每天早上九点整理一下 AI 新闻」' }}</span>
      </div>
      <button v-if="editing !== 'new'" class="small primary create" type="button" @click="editing = 'new'">新建</button>
    </section>

    <p v-if="!agentStore.enabled" class="setting-desc warn">「技能」页的总开关关着，到时间也不会运行</p>

    <section v-if="editing === 'new'" class="tile">
      <ScheduleForm :save="create" @cancel="editing = null" />
    </section>

    <p v-if="error" class="error">{{ error }}</p>

    <ul class="tasks">
      <li v-if="!schedulesStore.sorted.length && editing !== 'new'" class="empty setting-empty roomy">到了时间，桌宠会自动去做你交代的事，做完后告诉你</li>
      <li v-for="schedule in schedulesStore.sorted" :key="schedule.id" class="task schedule" :class="{ off: schedule.nextAt === null }">
        <ScheduleForm v-if="editing === schedule.id" :schedule="schedule" :save="(input) => save(schedule, input)" @cancel="editing = null" />
        <template v-else>
          <div class="body">
            <span class="title">{{ schedule.title }}</span>
            <span class="notes prompt" :title="schedule.prompt">{{ schedule.prompt }}</span>
            <span class="meta">
              <span>{{ schedule.rule.type === 'once' ? '' : '↻ ' }}{{ describeRule(schedule.rule, now) }}</span>
              <span v-if="schedule.nextAt !== null && schedule.rule.type !== 'once'">下一次：{{ formatRunTime(schedule.nextAt, now) }}</span>
            </span>
            <span v-if="schedule.lastRun" class="meta last-run" :class="schedule.lastRun.status">{{ lastRunText(schedule) }}</span>
            <div class="schedule-actions">
              <button class="small" type="button" :disabled="isRunning(schedule) || !agentStore.enabled" title="现在就运行一次，不影响之后的时间" @click="run(() => schedulesStore.runNow(schedule.id))">立即运行</button>
              <button v-if="hasSession(schedule)" class="small" type="button" title="打开它的对话，查看运行过程与每次的结果" @click="openSession(schedule)">查看结果</button>
              <button class="small" type="button" @click="editing = schedule.id">编辑</button>
              <button class="small danger" type="button" @click="handleRemove(schedule)">{{ confirmingRemove === schedule.id ? '确认删除？' : '删除' }}</button>
            </div>
          </div>
          <label class="switch" :title="schedule.enabled ? '停用' : '启用'">
            <input type="checkbox" :checked="schedule.enabled" :aria-label="`启用「${schedule.title}」`" @change="toggle(schedule, $event)" />
            <span class="switch-track" />
          </label>
        </template>
      </li>
    </ul>

    <p class="setting-desc">
      只有应用开着时才会运行；当时没有开着的，12 小时以内打开会补做一次。运行时需要授权的操作仍然会弹出卡片，30 分钟没有处理视为拒绝：会写入文件的任务，建议先「立即运行」一次，在卡片上选「始终允许」。
    </p>
  </div>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped src="../../css/settings/TaskSetting.css"></style>
<style scoped src="../../css/settings/ScheduleSetting.css"></style>
