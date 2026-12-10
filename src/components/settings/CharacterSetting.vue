<script setup lang="ts">
import type { EmotionState } from '@/character/modules/emotion'
import type { PersonalityState } from '@/character/modules/personality'
import type { PreferencesState } from '@/character/modules/preferences'
import type { RelationshipState } from '@/character/modules/relationship/state'
import type { CharacterModule, CharacterScene, CharacterStateKey } from '@/character/types'
import { useNow } from '@vueuse/core'
import { computed, ref } from 'vue'
import { CHARACTER_MODULES } from '@/character/modules'
import { familiarityOf } from '@/character/modules/relationship/state'
import { CHARACTER_SCENE_LABELS } from '@/character/types'
import { useCharacterStore } from '@/stores/character'
import { useModelsStore } from '@/stores/models'
import CharacterCircadian from './character/CharacterCircadian.vue'
import CharacterEmotion from './character/CharacterEmotion.vue'
import CharacterPersonality from './character/CharacterPersonality.vue'
import CharacterPreferences from './character/CharacterPreferences.vue'
import CharacterRelationship from './character/CharacterRelationship.vue'
import { score, timeAgo } from './character/format'

const characterStore = useCharacterStore()
const modelsStore = useModelsStore()

// 情绪的平复、作息都随时间变化：每 30 秒刷新一次
const clock = useNow({ interval: 30_000 })
const now = computed(() => clock.value.getTime())

// 当前角色此刻的状态（按经过的时间推进，不保存）
const reading = computed(() => characterStore.inspect(now.value))
const state = computed(() => reading.value?.state ?? null)
const pending = computed(() => characterStore.pendingDerivations())

function dataOf<S>(key: CharacterStateKey): S | null {
  return (state.value?.parts[key]?.data as S | undefined) ?? null
}

const personality = computed(() => dataOf<PersonalityState>('personality'))
const emotion = computed(() => dataOf<EmotionState>('emotion'))
const relationship = computed(() => dataOf<RelationshipState>('relationship'))
const preferences = computed(() => dataOf<PreferencesState>('preferences'))

// ===== 概览 =====

const statusText = computed(() => {
  if (characterStore.updating) return '正在用刚才的对话更新状态…'
  if (characterStore.deriving) return '正在由人设推导…'
  if (pending.value.length && !modelsStore.resolveTarget('characterDerive')) return '还没有配置对话模型：由人设得出的部分暂时用默认值'
  if (pending.value.some((key) => characterStore.derivationFailure(key))) return '由人设推导时出错，会再试'
  if (pending.value.length) return '人设有变化，会在后台重新推导'
  return state.value?.turns ? '每轮对话后在后台更新' : '还没有聊过天，各项都是初始的样子'
})

/** 由人设推导的项的情况 */
function derivationStatus(module: CharacterModule): string {
  if (!module.derive) return ''
  if (!pending.value.includes(module.key)) return '已由人设推导'
  if (characterStore.deriving) return '正在由人设推导…'
  const failure = characterStore.derivationFailure(module.key)
  if (failure) return failure.retryAt ? '推导失败，稍后自动重试' : '推导失败，下次聊天时再试'
  return state.value?.parts[module.key]?.source ? '人设改了，等待重新推导' : '还没有由人设推导'
}

/** 由人设推导的项是否推导失败了（等待重试） */
function derivationFailed(module: CharacterModule): boolean {
  return !!module.derive && pending.value.includes(module.key) && !characterStore.deriving && !!characterStore.derivationFailure(module.key)
}

function reset() {
  const name = reading.value?.profile.name ?? '当前角色'
  if (!confirm(`把「${name}」的状态恢复成初始的样子？相处中形成的情绪、关系、喜好都会清空；由人设得出的部分（人格、情绪的基准等）会保留。`)) return
  characterStore.reset()
}

// ===== 各项 =====

// 有专门界面的项；其他的（还没实现的）只显示说明
const VIEWS = new Set<CharacterStateKey>(['personality', 'circadian', 'emotion', 'relationship', 'preferences'])

/** 没有专门界面的项：聊天时写给角色的说明 */
function plainText(module: CharacterModule): string {
  if (!reading.value) return ''
  try {
    return module.describe(state.value?.parts[module.key]?.data, { scene: 'chat', now: now.value, profile: reading.value.profile }).trim()
  }
  catch {
    return ''
  }
}

// ===== 交给角色的说明 =====

const SCENES: CharacterScene[] = ['chat', 'task', 'proactive', 'event']
const scene = ref<CharacterScene>('chat')
const preview = computed(() => reading.value?.describe(scene.value) || '（没有要写的内容）')

// 原始数据：展开时才生成
const rawOpen = ref(false)
const rawData = computed(() => (rawOpen.value ? JSON.stringify(characterStore.current, null, 2) : ''))

function onRawToggle(event: Event) {
  rawOpen.value = (event.target as HTMLDetailsElement).open
}
</script>

<template>
  <div class="scene-setting character-setting">
    <section v-if="!reading" class="tile">
      <span class="setting-desc warn">还没有选中人设：角色状态按人设分别保存，请先在「角色」页添加或选择一个人设</span>
    </section>

    <template v-else>
      <section class="overview">
        <div class="overview-text">
          <span class="overview-label">角色状态</span>
          <span class="overview-level">{{ reading.profile.name }}</span>
          <span class="overview-hint">{{ statusText }}</span>
          <div class="overview-stats">
            <span class="stat"><b>{{ state?.turns ?? 0 }}</b>更新过的轮数</span>
            <span class="stat"><b>{{ state?.updatedAt ? timeAgo(state.updatedAt, now) : '还没有' }}</b>上次更新</span>
            <template v-if="relationship">
              <span class="stat"><b>{{ score(familiarityOf(relationship)) }}</b>熟悉度</span>
              <span class="stat"><b>{{ score(relationship.affection) }}</b>好感度</span>
            </template>
          </div>
        </div>
        <button class="reset-button" type="button" title="恢复成初始的样子（保留由人设得出的部分）" @click="reset">恢复初始</button>
      </section>
      <span v-if="characterStore.lastError" class="setting-desc warn">上次更新或推导时出错：{{ characterStore.lastError }}</span>

      <template v-for="module in CHARACTER_MODULES" :key="module.key">
        <CharacterPersonality
          v-if="module.key === 'personality' && personality"
          :label="module.label"
          :state="personality"
          :status="derivationStatus(module)"
          :failed="derivationFailed(module)"
        />
        <CharacterCircadian v-else-if="module.key === 'circadian'" :label="module.label" :now="now" />
        <CharacterEmotion
          v-else-if="module.key === 'emotion' && emotion"
          :label="module.label"
          :state="emotion"
          :now="now"
          :status="derivationStatus(module)"
          :failed="derivationFailed(module)"
        />
        <CharacterRelationship
          v-else-if="module.key === 'relationship' && relationship"
          :label="module.label"
          :state="relationship"
          :now="now"
          :status="derivationStatus(module)"
          :failed="derivationFailed(module)"
        />
        <CharacterPreferences
          v-else-if="module.key === 'preferences' && preferences"
          :label="module.label"
          :state="preferences"
          :now="now"
          :status="derivationStatus(module)"
          :failed="derivationFailed(module)"
        />
        <section v-else-if="!VIEWS.has(module.key)" class="tile">
          <header class="tile-head">
            <span class="tile-icon">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="5" y="4" width="14" height="17" rx="2" />
                <path d="M9 9h6M9 13h6M9 17h4" />
              </svg>
            </span>
            <span class="tile-title">{{ module.label }}</span>
          </header>
          <p v-if="plainText(module)" class="text">{{ plainText(module) }}</p>
          <p v-else class="setting-empty">还没有实现，暂时没有内容</p>
        </section>
      </template>

      <section class="tile">
        <header class="tile-head">
          <span class="tile-icon">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 5h16v11H9l-5 4z" />
            </svg>
          </span>
          <span class="tile-title">交给角色的说明</span>
        </header>
        <span class="setting-desc">每次回复前附在这一轮的参考信息里交给角色，不同场景写的内容不同；主动搭话时判断要不要说话也会参考。下面是此刻的内容</span>
        <div class="chips">
          <button
            v-for="item in SCENES"
            :key="item"
            class="chip filter"
            :class="{ active: item === scene }"
            type="button"
            @click="scene = item"
          >
            {{ CHARACTER_SCENE_LABELS[item] }}
          </button>
        </div>
        <pre class="preview">{{ preview }}</pre>
      </section>

      <section class="tile">
        <details class="raw raw-data" @toggle="onRawToggle">
          <summary>保存的原始数据</summary>
          <pre class="preview code">{{ rawData }}</pre>
        </details>
      </section>
    </template>
  </div>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped src="../../css/settings/MemorySetting.css"></style>
<style scoped src="../../css/settings/CharacterSetting.css"></style>
