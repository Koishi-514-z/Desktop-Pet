<script setup lang="ts">
import type { Rect } from '@/guide/geometry'
import { useWindowSize } from '@vueuse/core'
import { computed, nextTick, ref, watch } from 'vue'
import { GUIDE_SKILL_ID, NEXT_STEP_MESSAGE } from '@/agent/skills/guide'
import { arrowBetween, placeCallout } from '@/guide/layout'
import { useChatStore } from '@/stores/chat'
import { useGuideStore } from '@/stores/guide'

// 屏幕指引的标注：高亮框与编号标出要操作的位置，第一步再用箭头连到说明卡片。
// 除了说明卡片，标注都不接收鼠标（pointer-events: none），点击照常落到下方的程序上

const guideStore = useGuideStore()
const chatStore = useChatStore()
const { width, height } = useWindowSize()

const guide = computed(() => guideStore.current)
const located = computed(() => guide.value?.steps.filter((step) => step.rect) ?? [])
// 第一步：箭头从说明卡片指向它
const primary = computed(() => located.value[0] ?? null)

// 说明卡片的大小（显示后量出实际大小，用于排版）
const card = ref<HTMLElement>()
const cardSize = ref({ width: 300, height: 150 })

watch(guide, () => nextTick(() => {
  if (card.value) cardSize.value = { width: card.value.offsetWidth, height: card.value.offsetHeight }
}), { immediate: true })

const cardRect = computed<Rect>(() => {
  const viewport = { width: width.value, height: height.value }
  // 没有标出位置时，卡片放在屏幕上方中间
  const position = primary.value?.rect
    ? placeCallout(primary.value.rect, cardSize.value, viewport)
    : { x: (viewport.width - cardSize.value.width) / 2, y: 80 }
  return { x: position.x, y: position.y, ...cardSize.value }
})

const arrow = computed(() => (primary.value?.rect ? arrowBetween(cardRect.value, primary.value.rect) : null))

function boxStyle(rect: Rect) {
  // 高亮框比元素稍大一点，不压住元素的边缘
  return { left: `${rect.x - 5}px`, top: `${rect.y - 5}px`, width: `${rect.width + 10}px`, height: `${rect.height + 10}px` }
}

function next() {
  guideStore.dismiss()
  void chatStore.sendMessage(NEXT_STEP_MESSAGE, { requestedSkills: [GUIDE_SKILL_ID] })
}
</script>

<template>
  <div v-if="guide" class="screen-guide" aria-live="polite">
    <div
      v-for="step in located"
      :key="step.number"
      class="guide-target"
      :class="{ primary: step === primary }"
      :style="boxStyle(step.rect!)"
    >
      <span class="guide-number">{{ step.number }}</span>
    </div>

    <svg v-if="arrow" class="guide-arrow" :viewBox="`0 0 ${width} ${height}`" :width="width" :height="height" aria-hidden="true">
      <path class="arrow-outline" :d="arrow.path" />
      <path class="arrow-line" :d="arrow.path" />
      <polygon class="arrow-head" :points="arrow.head" />
    </svg>

    <section ref="card" class="guide-card" :style="{ left: `${cardRect.x}px`, top: `${cardRect.y}px` }">
      <header class="guide-card-head">
        <span class="guide-title">屏幕指引</span>
        <span class="guide-window" :title="guide.window">{{ guide.window }}</span>
        <button type="button" class="guide-close" title="关闭标注" @click="guideStore.dismiss()">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
        </button>
      </header>
      <ol class="guide-steps">
        <li v-for="step in guide.steps" :key="step.number" :class="{ missing: !step.rect }">
          <span class="step-number">{{ step.number }}</span>
          <span class="step-text">
            {{ step.instruction }}
            <code v-if="step.text">{{ step.text }}</code>
            <em v-if="!step.rect">（没有在这块屏幕上标出）</em>
          </span>
        </li>
      </ol>
      <p v-if="guide.note" class="guide-note">{{ guide.note }}</p>
      <footer class="guide-actions">
        <button type="button" class="guide-button" @click="guideStore.dismiss()">知道了</button>
        <button type="button" class="guide-button primary" title="桌宠会再看一次屏幕，标出下一步" @click="next">做好了，下一步</button>
      </footer>
    </section>
  </div>
</template>

<style scoped src="../css/ScreenGuide.css"></style>
