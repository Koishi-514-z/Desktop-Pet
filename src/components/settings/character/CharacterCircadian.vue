<script setup lang="ts">
import { computed } from 'vue'
import { bodyAt, festiveNight, RHYTHMS, rhythmOf, timeLine, weekLine } from '@/character/modules/circadian'
import { addDays, dayOf, restOf } from '@/character/modules/circadian/calendar'

const props = defineProps<{
  label: string
  now: number
}>()

type Phase = 'late' | 'morning' | 'day' | 'evening' | 'night'

/** 一段时间属于一天中的哪个阶段（决定颜色） */
function phaseOf(from: number): Phase {
  if (from >= 23 || from < 5) return 'late'
  if (from < 9) return 'morning'
  if (from < 17) return 'day'
  if (from < 19) return 'evening'
  return 'night'
}

// 一天中的各段时间，宽度按小时数
const parts = RHYTHMS.map((rhythm, index) => {
  const to = RHYTHMS[index + 1]?.from ?? 24
  return { ...rhythm, to, phase: phaseOf(rhythm.from), title: `${rhythm.from} 点到 ${to} 点：${rhythm.body}。${rhythm.manner}` }
})

const TICKS = [0, 6, 12, 18, 24]

const date = computed(() => new Date(props.now))
const current = computed(() => rhythmOf(date.value.getHours()))
const nowPercent = computed(() => (date.value.getHours() + date.value.getMinutes() / 60) / 24 * 100)

const festive = computed(() => festiveNight(props.now))
// 「今天」从凌晨 5 点算起：深夜 1 点还算前一天
const today = computed(() => dayOf(props.now))
const restToday = computed(() => restOf(today.value))
const restTomorrow = computed(() => restOf(addDays(today.value, 1)))
</script>

<template>
  <section class="tile">
    <header class="tile-head">
      <span class="tile-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
        </svg>
      </span>
      <span class="tile-title">{{ label }}</span>
      <span class="tile-summary">{{ restToday ?? '工作日' }}</span>
    </header>
    <span class="setting-desc">一天中不同的时间、一周中不同的日子里角色的样子。只由现在的时间决定，不保存数据，也不随对话变化</span>

    <p class="text">{{ timeLine(now) }}</p>

    <div class="block">
      <div class="strip-wrap">
        <div class="day-strip">
          <span
            v-for="part in parts"
            :key="part.from"
            class="strip-part"
            :class="[`phase-${part.phase}`, { current: part.from === current.from }]"
            :style="{ flex: part.to - part.from }"
            :title="part.title"
          />
        </div>
        <span class="strip-now" :style="{ left: `${nowPercent}%` }" />
      </div>
      <div class="strip-ticks">
        <span v-for="tick in TICKS" :key="tick">{{ tick }}</span>
      </div>
    </div>

    <dl class="facts">
      <template v-if="festive">
        <dt>今晚</dt>
        <dd>{{ festive }}</dd>
      </template>
      <template v-else>
        <dt>这时候</dt>
        <dd>{{ bodyAt(now) }}</dd>
        <dt>说话</dt>
        <dd>{{ current.manner }}</dd>
        <dt>这一天</dt>
        <dd>{{ weekLine(now, 'chat') }}</dd>
      </template>
      <dt>休息日</dt>
      <dd>今天{{ restToday ? `是${restToday}` : '要上班上学' }}，明天{{ restTomorrow ? `是${restTomorrow}` : '要上班上学' }}<span class="muted">（凌晨 5 点前算前一天）</span></dd>
    </dl>
  </section>
</template>

<style scoped src="../../../css/settings/SceneSetting.css"></style>
<style scoped src="../../../css/settings/MemorySetting.css"></style>
<style scoped src="../../../css/settings/CharacterSetting.css"></style>
