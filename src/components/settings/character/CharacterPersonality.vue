<script setup lang="ts">
import type { PersonalityState } from '@/character/modules/personality'
import { computed } from 'vue'

const props = defineProps<{
  label: string
  state: PersonalityState
  /** 由人设推导的情况，如「已由人设推导」 */
  status: string
  /** 由人设推导失败了：状态文字显示为黄色 */
  failed?: boolean
}>()

const FIELDS = [
  { key: 'temperament', label: '情绪倾向' },
  { key: 'interaction', label: '和用户相处' },
  { key: 'speech', label: '说话习惯' },
] as const

const empty = computed(() => !props.state.traits.length && !props.state.core)
const fields = computed(() => FIELDS.filter((field) => props.state[field.key]))
</script>

<template>
  <section class="tile">
    <header class="tile-head">
      <span class="tile-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="8" r="4" />
          <path d="M4 21a8 8 0 0 1 16 0" />
        </svg>
      </span>
      <span class="tile-title">{{ label }}</span>
      <span class="tile-summary" :class="{ warn: failed }">{{ status }}</span>
    </header>
    <span class="setting-desc">由人设总结出的核心人格，聊天和主动搭话时都按它来表现；人设改了才重新总结</span>

    <span v-if="empty" class="setting-desc warn">还没有由人设总结出来</span>
    <template v-else>
      <div v-if="state.traits.length" class="chips">
        <span v-for="trait in state.traits" :key="trait" class="chip">{{ trait }}</span>
      </div>
      <p v-if="state.core" class="text">{{ state.core }}</p>
      <dl v-if="fields.length" class="facts">
        <template v-for="field in fields" :key="field.key">
          <dt>{{ field.label }}</dt>
          <dd>{{ state[field.key] }}</dd>
        </template>
      </dl>
    </template>
  </section>
</template>

<style scoped src="../../../css/settings/SceneSetting.css"></style>
<style scoped src="../../../css/settings/MemorySetting.css"></style>
<style scoped src="../../../css/settings/CharacterSetting.css"></style>
