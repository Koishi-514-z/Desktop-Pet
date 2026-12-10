<script setup lang="ts">
import type { EmotionState } from '@/character/modules/emotion'
import { computed } from 'vue'
import { EMOTION_DIMENSIONS, levelOf, NOTICEABLE } from '@/character/modules/emotion'
import { formatMinutes } from '@/proactive/triggers'
import { score, timeAgo } from './format'

const props = defineProps<{
  label: string
  state: EmotionState
  now: number
  /** 基准由人设推导的情况 */
  status: string
  /** 由人设推导失败了：状态文字显示为黄色 */
  failed?: boolean
}>()

const rows = computed(() => EMOTION_DIMENSIONS.map((dimension) => {
  const value = props.state.current[dimension.key]
  const base = props.state.baseline[dimension.key]
  const offset = value - base
  const note = offset >= NOTICEABLE ? `比平时更${dimension.higher}` : offset <= -NOTICEABLE ? `比平时更${dimension.lower}` : ''
  const word = dimension.levels[levelOf(value)]
  return {
    key: dimension.key,
    label: dimension.label,
    value,
    base,
    note: note ? `${word}（${note}）` : word,
    changed: !!note,
    title: `${dimension.meaning}。平时 ${score(base)}；偏离平时的部分，每过 ${formatMinutes(dimension.halfLife)}减少一半`,
  }
}))
</script>

<template>
  <section class="tile">
    <header class="tile-head">
      <span class="tile-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01" />
        </svg>
      </span>
      <span class="tile-title">{{ label }}</span>
      <span class="tile-summary" :class="{ warn: failed }">{{ status }}</span>
    </header>
    <span class="setting-desc">条是此刻的情绪，竖线是平时的样子（基准，由人设得出）。每轮对话后由模型判断情绪的起伏，之后随时间慢慢回到基准</span>

    <div class="meters">
      <div v-for="row in rows" :key="row.key" class="meter" :title="row.title">
        <span class="meter-label">{{ row.label }}</span>
        <span class="meter-bar">
          <span class="meter-fill" :style="{ width: `${row.value}%` }" />
          <span class="meter-mark" :style="{ left: `${row.base}%` }" />
        </span>
        <span class="meter-value">{{ score(row.value) }}</span>
        <span class="meter-note" :class="{ changed: row.changed }">{{ row.note }}</span>
      </div>
    </div>

    <dl v-if="state.cause" class="facts">
      <dt>情绪起伏的原因</dt>
      <dd>{{ state.cause }}<span v-if="state.causeAt" class="muted">（{{ timeAgo(state.causeAt, now) }}）</span></dd>
    </dl>
    <span v-else class="setting-desc">情绪平稳，没有特别的起伏</span>
  </section>
</template>

<style scoped src="../../../css/settings/SceneSetting.css"></style>
<style scoped src="../../../css/settings/MemorySetting.css"></style>
<style scoped src="../../../css/settings/CharacterSetting.css"></style>
