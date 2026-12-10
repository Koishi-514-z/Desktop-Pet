<script setup lang="ts">
import type { RelationshipState } from '@/character/modules/relationship/state'
import { computed } from 'vue'
import { MIN_HOUR_SAMPLES, MOMENT_MIN_VIVIDNESS, TOPIC_MIN_HEAT, usualHours } from '@/character/modules/relationship/describe'
import {
  affectionWordOf,
  currentStreak,
  familiarityOf,
  momentVividness,
  MOMENT_TONES,
  stageOf,
  topicHeat,
} from '@/character/modules/relationship/state'
import { formatStamp, score, timeAgo } from './format'

const props = defineProps<{
  label: string
  state: RelationshipState
  now: number
  /** 关系的起点由人设推导的情况 */
  status: string
  /** 由人设推导失败了：状态文字显示为黄色 */
  failed?: boolean
}>()

const familiarity = computed(() => familiarityOf(props.state))
// 说明中写给角色的是「你对用户……」，这里去掉「你」
const affectionWord = computed(() => affectionWordOf(props.state.affection).replace(/^你/, ''))
const rhythm = computed(() => props.state.rhythm)
const streak = computed(() => currentStreak(rhythm.value, props.now))
const interruptShare = computed(() => (rhythm.value.replies >= 1 ? rhythm.value.interrupted / rhythm.value.replies : 0))

const names = computed(() => [
  props.state.names.user && `称呼用户「${props.state.names.user}」`,
  props.state.names.me && `用户叫角色「${props.state.names.me}」`,
].filter(Boolean).join('；'))

// ===== 一天中什么时间来 =====

const hourTotal = computed(() => rhythm.value.hours.reduce((sum, count) => sum + count, 0))
const usual = computed(() => (hourTotal.value >= MIN_HOUR_SAMPLES ? usualHours(rhythm.value.hours) : []))
const usualSet = computed(() => new Set(usual.value.flat()))
const currentHour = computed(() => new Date(props.now).getHours())
const hourBars = computed(() => {
  const max = Math.max(...rhythm.value.hours, 0)
  return rhythm.value.hours.map((count, hour) => ({
    hour,
    height: max > 0 ? count / max * 100 : 0,
    title: `${hour} 点：${count.toFixed(1)} 次（越早的越淡）`,
  }))
})
const usualText = computed(() => {
  if (!hourTotal.value) return '还没有记录'
  if (!usual.value.length) return '次数还少，看不出规律'
  return `常在 ${usual.value.map((group) => `${group[0]} 点到 ${group.at(-1)! + 1} 点`).join('、')}来`
})

// ===== 话题、帮忙、心得、回忆 =====

const topics = computed(() => props.state.topics
  .map((topic) => ({ name: topic.name, heat: topicHeat(topic, props.now), at: topic.at }))
  .sort((a, b) => b.heat - a.heat))

const helps = computed(() => Object.entries(rhythm.value.helps).sort((a, b) => b[1] - a[1]))

const moments = computed(() => props.state.moments
  .map((moment) => ({ ...moment, vividness: momentVividness(moment, props.now) }))
  .sort((a, b) => b.at - a.at))
</script>

<template>
  <section class="tile">
    <header class="tile-head">
      <span class="tile-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z" />
        </svg>
      </span>
      <span class="tile-title">{{ label }}</span>
      <span class="tile-summary" :class="{ warn: failed }">{{ status }}</span>
    </header>
    <span class="setting-desc">熟悉度由相处的经历算出（聊天的日子、轮数、交心的程度），好感度每轮由模型判断；竖线是人设中的起点</span>

    <div class="meters">
      <div class="meter" title="由一起聊天的日子、聊的轮数和交心的程度算出">
        <span class="meter-label">熟悉度</span>
        <span class="meter-bar">
          <span class="meter-fill" :style="{ width: `${familiarity}%` }" />
          <span class="meter-mark" :style="{ left: `${state.origin.familiarity}%` }" />
        </span>
        <span class="meter-value">{{ score(familiarity) }}</span>
        <span class="meter-note">{{ stageOf(familiarity) }}</span>
      </div>
      <div class="meter" title="越接近两端越难再变；闹别扭后低于起点的部分会在几天里慢慢恢复">
        <span class="meter-label">好感度</span>
        <span class="meter-bar">
          <span class="meter-fill" :style="{ width: `${state.affection}%` }" />
          <span class="meter-mark" :style="{ left: `${state.origin.affection}%` }" />
        </span>
        <span class="meter-value">{{ score(state.affection) }}</span>
        <span class="meter-note" :title="affectionWord">{{ affectionWord }}</span>
      </div>
    </div>

    <dl class="facts">
      <dt>设定中的关系</dt>
      <dd>{{ state.origin.role || '人设中没有提到' }}<span class="muted">（起点：熟悉度 {{ score(state.origin.familiarity) }}，好感度 {{ score(state.origin.affection) }}）</span></dd>
      <dt>相处</dt>
      <dd v-if="rhythm.metAt">
        {{ formatStamp(rhythm.metAt, now) }} 第一次聊天，{{ rhythm.days }} 天聊过天，一共 {{ rhythm.chats }} 轮
      </dd>
      <dd v-else>还没有在这里聊过天</dd>
      <template v-if="rhythm.metAt">
        <dt>上次聊天</dt>
        <dd>{{ timeAgo(rhythm.lastChatAt, now) }}<span class="muted">（连续聊天 {{ streak }} 天，最长 {{ rhythm.bestStreak }} 天）</span></dd>
      </template>
      <dt>交心</dt>
      <dd>累计 {{ score(state.openness) }}<span class="muted">（用户说心里话的程度，越多越熟悉）</span></dd>
      <template v-if="names">
        <dt>称呼</dt>
        <dd>{{ names }}</dd>
      </template>
      <template v-if="state.impression">
        <dt>对用户的印象</dt>
        <dd>{{ state.impression }}</dd>
      </template>
      <template v-if="rhythm.replies >= 1">
        <dt>被打断</dt>
        <dd>{{ Math.round(interruptShare * 100) }}%<span class="muted">（最近说话时被用户打断的比例）</span></dd>
      </template>
    </dl>

    <div class="block">
      <span class="section-label">用户什么时间来 · {{ usualText }}</span>
      <div class="histogram">
        <span
          v-for="bar in hourBars"
          :key="bar.hour"
          class="hist-bar"
          :class="{ usual: usualSet.has(bar.hour), now: bar.hour === currentHour }"
          :style="{ height: `${bar.height}%` }"
          :title="bar.title"
        />
      </div>
      <div class="strip-ticks">
        <span v-for="tick in [0, 6, 12, 18, 24]" :key="tick">{{ tick }}</span>
      </div>
    </div>

    <div class="block">
      <span class="section-label">常聊的话题（淡色的还不够热，不写进说明）</span>
      <div v-if="topics.length" class="chips">
        <span
          v-for="topic in topics"
          :key="topic.name"
          class="chip"
          :class="{ dim: topic.heat < TOPIC_MIN_HEAT }"
          :title="`热度 ${topic.heat.toFixed(1)}，上次聊到：${timeAgo(topic.at, now)}`"
        >{{ topic.name }} · {{ topic.heat.toFixed(1) }}</span>
      </div>
      <span v-else class="setting-desc">还没有</span>
    </div>

    <div class="block">
      <span class="section-label">常找角色帮忙</span>
      <div v-if="helps.length" class="chips">
        <span v-for="[name, count] in helps" :key="name" class="chip plain">{{ name }} × {{ count.toFixed(1) }}</span>
      </div>
      <span v-else class="setting-desc">还没有</span>
    </div>

    <div class="block">
      <span class="section-label">相处的心得</span>
      <ul v-if="state.rapport.length" class="entry-list">
        <li v-for="note in state.rapport" :key="note.id" class="entry">
          <span class="entry-text">{{ note.text }}</span>
          <span class="entry-meta">{{ timeAgo(note.at, now) }}记下或确认</span>
        </li>
      </ul>
      <span v-else class="setting-desc">还没有</span>
    </div>

    <div class="block">
      <span class="section-label">共同的回忆（淡色的已经不再提起）</span>
      <ul v-if="moments.length" class="entry-list">
        <li v-for="moment in moments" :key="moment.id" class="entry" :class="{ dim: moment.vividness < MOMENT_MIN_VIVIDNESS }">
          <span class="entry-head">
            <span class="chip plain">{{ MOMENT_TONES[moment.tone].label }}</span>
            <span class="entry-meta">{{ formatStamp(moment.at, now) }} · 深刻程度 {{ Math.round(moment.vividness * 100) }}%</span>
          </span>
          <span class="entry-text">{{ moment.text }}</span>
        </li>
      </ul>
      <span v-else class="setting-desc">还没有</span>
    </div>
  </section>
</template>

<style scoped src="../../../css/settings/SceneSetting.css"></style>
<style scoped src="../../../css/settings/MemorySetting.css"></style>
<style scoped src="../../../css/settings/CharacterSetting.css"></style>
