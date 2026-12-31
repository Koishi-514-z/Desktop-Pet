<script setup lang="ts">
import type { Schedule, ScheduleInput, ScheduleRepeat } from '@/schedules/model'
import { computed, reactive, ref } from 'vue'
import { errorMessage } from '@/agent/utils'
import { buildRule, describeRule, formatRunTime, nextRunAt, REPEAT_LABELS, ruleInput, WEEKDAY_LABELS } from '@/schedules/model'

// 新建或编辑一个定时任务的表单
const props = defineProps<{
  /** 编辑的定时任务；新建时没有 */
  schedule?: Schedule
  /** 保存；出错时（如时间已经过去）显示原因，留在表单中 */
  save: (input: ScheduleInput) => void
}>()
const emit = defineEmits<{ cancel: [] }>()

const initial = props.schedule && ruleInput(props.schedule.rule)
const form = reactive({
  title: props.schedule?.title ?? '',
  prompt: props.schedule?.prompt ?? '',
  repeat: (initial?.repeat ?? 'daily') as ScheduleRepeat,
  date: initial?.at?.slice(0, 10) ?? '',
  time: initial?.at?.slice(11) ?? initial?.time ?? '09:00',
  weekdays: initial?.weekdays ?? [1],
  day: initial?.day ?? 1,
})
const error = ref('')

function ruleOfForm() {
  const { repeat, date, time, weekdays, day } = form
  return buildRule(repeat === 'once' ? { repeat, at: date && time ? `${date} ${time}` : undefined } : { repeat, time, weekdays, day })
}

/** 填写的时间是什么意思、下一次在什么时候；还没有填好时为空 */
const preview = computed(() => {
  try {
    const rule = ruleOfForm()
    const next = nextRunAt(rule, Date.now())
    if (next === null) return '这个时间已经过去了'
    return rule.type === 'once' ? describeRule(rule) : `${describeRule(rule)}，下一次在${formatRunTime(next)}`
  }
  catch {
    return ''
  }
})

function toggleWeekday(day: number) {
  form.weekdays = form.weekdays.includes(day) ? form.weekdays.filter((item) => item !== day) : [...form.weekdays, day]
}

function submit() {
  try {
    props.save({ title: form.title, prompt: form.prompt, rule: ruleOfForm() })
    error.value = ''
  }
  catch (e) {
    error.value = errorMessage(e)
  }
}
</script>

<template>
  <form class="edit" @submit.prevent="submit">
    <input v-model="form.title" class="field title" placeholder="名称，如：整理 AI 新闻" aria-label="名称" maxlength="40" />
    <textarea
      v-model="form.prompt"
      class="field"
      rows="4"
      placeholder="到时间要做的事，写得完整一些，如：搜索过去一天 AI 领域的重要新闻，挑 5 条写成 Word 文档，保存到「文档」文件夹，文件名带上日期"
      aria-label="要做的事"
    />
    <div class="row">
      <select v-model="form.repeat" class="field repeat" title="重复">
        <option v-for="(label, id) in REPEAT_LABELS" :key="id" :value="id">{{ label }}</option>
      </select>
      <input v-if="form.repeat === 'once'" v-model="form.date" class="field date" type="date" title="日期" />
      <label v-if="form.repeat === 'monthly'" class="day">
        <input v-model.number="form.day" class="field" type="number" min="1" max="31" title="几号，这个月没有这一天时为月末" />号
      </label>
      <input v-model="form.time" class="field time" type="time" title="时刻" />
    </div>
    <div v-if="form.repeat === 'weekly'" class="weekdays" role="group" aria-label="星期几">
      <button
        v-for="(label, day) in WEEKDAY_LABELS"
        :key="day"
        class="fps-chip weekday"
        :class="{ active: form.weekdays.includes(Number(day)) }"
        type="button"
        :aria-pressed="form.weekdays.includes(Number(day))"
        @click="toggleWeekday(Number(day))"
      >
        {{ label }}
      </button>
    </div>
    <p v-if="error" class="error">{{ error }}</p>
    <div class="row end">
      <span class="preview">{{ preview }}</span>
      <button class="small" type="button" @click="emit('cancel')">取消</button>
      <button class="small primary" type="submit" :disabled="!form.title.trim() || !form.prompt.trim()">保存</button>
    </div>
  </form>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped src="../../css/settings/TaskSetting.css"></style>
<style scoped src="../../css/settings/ScheduleSetting.css"></style>
