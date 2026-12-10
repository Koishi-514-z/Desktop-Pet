<script setup lang="ts">
import type { Preference, PreferencesState } from '@/character/modules/preferences'
import { computed } from 'vue'
import { isReviewDue, LEVEL_WORDS, ORIGIN_LABELS } from '@/character/modules/preferences'
import { formatStamp, timeAgo } from './format'

const props = defineProps<{
  label: string
  state: PreferencesState
  now: number
  /** 喜好的起点由人设推导的情况 */
  status: string
  /** 由人设推导失败了：状态文字显示为黄色 */
  failed?: boolean
}>()

// 最强烈的在前，同样强烈的最近提起的在前
const likes = computed(() => props.state.items
  .filter((item) => item.level > 0)
  .sort((a, b) => b.level - a.level || b.seenAt - a.seenAt))
const dislikes = computed(() => props.state.items
  .filter((item) => item.level < 0)
  .sort((a, b) => a.level - b.level || b.seenAt - a.seenAt))
const groups = computed(() => [
  { key: 'likes', label: '喜欢', items: likes.value },
  { key: 'dislikes', label: '不喜欢', items: dislikes.value },
])

function meta(item: Preference): string {
  return [
    ORIGIN_LABELS[item.origin],
    item.since ? `${formatStamp(item.since, props.now)} 形成` : '',
    item.seenAt ? `${timeAgo(item.seenAt, props.now)}提起` : '',
  ].filter(Boolean).join(' · ')
}

const notable = computed(() => props.state.journal.filter((entry) => entry.notable).length)
const due = computed(() => isReviewDue(props.state, props.now))
// 最近的对话在前
const journal = computed(() => [...props.state.journal].reverse())
</script>

<template>
  <section class="tile">
    <header class="tile-head">
      <span class="tile-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z" />
        </svg>
      </span>
      <span class="tile-title">{{ label }}</span>
      <span class="tile-summary" :class="{ warn: failed }">{{ status }}</span>
    </header>
    <span class="setting-desc">起初来自人设，相处中慢慢变化。不是每轮都更新：隔一段时间、聊到喜好的对话够多时，才回顾一次这段时间的对话</span>

    <div v-for="group in groups" :key="group.key" class="block">
      <span class="section-label">{{ group.label }}（{{ group.items.length }}）</span>
      <ul v-if="group.items.length" class="entry-list">
        <li v-for="item in group.items" :key="item.id" class="entry">
          <span class="entry-head">
            <span class="chip" :class="[item.level > 0 ? 'like' : 'dislike', { strong: Math.abs(item.level) === 3 }]">{{ LEVEL_WORDS[item.level] }}</span>
            <span class="entry-text">{{ item.subject }}</span>
          </span>
          <span v-if="item.reason" class="entry-text muted">{{ item.reason }}</span>
          <span class="entry-meta">{{ meta(item) }}</span>
        </li>
      </ul>
      <span v-else class="setting-desc">还没有</span>
    </div>

    <dl class="facts">
      <dt>上次回顾</dt>
      <dd>{{ state.reviewedAt ? timeAgo(state.reviewedAt, now) : '还没有回顾过' }}</dd>
      <dt>之后的对话</dt>
      <dd>记下 {{ state.journal.length }} 轮，其中 {{ notable }} 轮聊到了喜好</dd>
      <dt>下次回顾</dt>
      <dd :class="{ ok: due }">{{ due ? '已经到时候了，下一轮对话后回顾' : '还没到时候' }}</dd>
    </dl>

    <details v-if="journal.length" class="raw">
      <summary>上次回顾以来的对话摘录</summary>
      <ul class="entry-list">
        <li v-for="entry in journal" :key="entry.at" class="entry">
          <span class="entry-head">
            <span class="entry-meta">{{ formatStamp(entry.at, now) }}</span>
            <span v-if="entry.notable" class="chip">聊到喜好</span>
          </span>
          <span class="entry-text">{{ entry.user ? `用户：${entry.user}` : `主动搭话：${entry.trigger ?? ''}` }}</span>
          <span class="entry-text muted">角色：{{ entry.reply }}</span>
        </li>
      </ul>
    </details>
  </section>
</template>

<style scoped src="../../../css/settings/SceneSetting.css"></style>
<style scoped src="../../../css/settings/MemorySetting.css"></style>
<style scoped src="../../../css/settings/CharacterSetting.css"></style>
