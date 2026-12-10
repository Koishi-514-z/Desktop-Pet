<script setup lang="ts">
import { useWindowSize } from '@vueuse/core'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { isTauri, useDesktopCursor } from '@/composables/desktop'
import { useSceneStore } from '@/stores/scene'

/**
 * 悬浮球：打开 / 收起对话、设置面板（待办在设置中）。
 *
 * 空闲时只是一个靠在窗口边缘、露出一半的小球；鼠标移到球上时，球滑出，旁边展开一条毛玻璃胶囊，里面是两个按钮，
 * 鼠标离开一会儿后再收起。收起时只有露出的半个球响应鼠标，不挡住下方应用的点击。
 *
 * 按住球可以拖到任意位置，松开后吸附到较近的左边或右边，记住停靠的位置；按下后几乎没有移动就松开算点击。
 *
 * 桌面应用中窗口开启鼠标穿透时网页收不到鼠标事件（见 composables/desktop.ts），
 * 所以用轮询到的全局鼠标坐标判断是否悬停；浏览器中用普通的鼠标进出事件。
 * 按住鼠标期间窗口不会穿透，拖动时可以照常收到鼠标移动
 */

// 鼠标离开后，等多久再收起（毫秒）：在按钮之间移动、稍微移出一点时不会马上收起
const COLLAPSE_DELAY = 400
// 悬浮球的直径（与 CSS 中的 --orb 一致）
const ORB_SIZE = 46
// 按下后移动超过这个距离（像素）才算拖动，否则算点击
const DRAG_THRESHOLD = 5
// 悬浮球与窗口上下边缘至少保持的距离（像素）：按钮的提示文字也放得下
const EDGE_GAP = 16
// 离窗口顶端多近时，提示文字改为显示在按钮下方
const TIPS_BELOW_WITHIN = 80

const sceneStore = useSceneStore()
const cursor = useDesktopCursor()
const { width: windowWidth, height: windowHeight } = useWindowSize()

const chat = computed(() => sceneStore.interactiveAreaState)
const settings = computed(() => sceneStore.settingBoxState)

const barRef = ref<HTMLElement>()
const orbRef = ref<HTMLElement>()

// ===== 位置 =====

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

// 球心的纵坐标：不超出窗口上下边缘
function clampY(y: number) {
  return clamp(y, ORB_SIZE / 2 + EDGE_GAP, windowHeight.value - ORB_SIZE / 2 - EDGE_GAP)
}

// 拖动中球心的位置（页面坐标）；没有在拖动时为 null
const dragPoint = ref<{ x: number, y: number } | null>(null)
const dragging = computed(() => dragPoint.value !== null)

const side = computed(() => (sceneStore.dockPosition.side === 'left' ? 'left' : 'right'))

// 收起时的球心：停靠时在窗口左边或右边的边缘上（露出一半），拖动时跟着鼠标
const anchor = computed(() => {
  if (dragPoint.value) return dragPoint.value
  return {
    x: side.value === 'left' ? 0 : windowWidth.value,
    y: clampY(sceneStore.dockPosition.y * windowHeight.value),
  }
})

const tipsBelow = computed(() => anchor.value.y < TIPS_BELOW_WITHIN)

// ===== 展开与收起 =====

// 鼠标是否在悬浮球（收起时）或整条胶囊（展开时）上
const hovering = ref(false)
// 用键盘（Tab）把焦点移到按钮上时保持展开；用鼠标点过按钮后焦点虽然还在按钮上，但不算，鼠标移开照常收起
const focused = ref(false)
const expanded = ref(false)

let collapseTimer: ReturnType<typeof setTimeout> | undefined

function cancelCollapse() {
  clearTimeout(collapseTimer)
  collapseTimer = undefined
}

function onFocusIn(event: FocusEvent) {
  focused.value = (event.target as HTMLElement).matches(':focus-visible')
}

watch([hovering, focused], ([hover, focus]) => {
  // 拖动时不展开
  if (dragging.value) return
  if (hover || focus) {
    cancelCollapse()
    expanded.value = true
  }
  else if (expanded.value && !collapseTimer) {
    collapseTimer = setTimeout(() => {
      collapseTimer = undefined
      expanded.value = false
    }, COLLAPSE_DELAY)
  }
})

// 点是否落在元素上（只算窗口内的部分：露出一半的悬浮球，另一半在窗口外）
function contains(element: HTMLElement | undefined, x: number, y: number) {
  if (!element || x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false
  const rect = element.getBoundingClientRect()
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

if (isTauri) {
  watch(cursor, (position) => {
    if (!position || dragging.value) return
    // 展开时整条胶囊都算悬停（包括按钮之间的空隙），收起时只有悬浮球
    hovering.value = contains(expanded.value ? barRef.value : orbRef.value, position.x, position.y)
  })
}

function onPointerEnter() {
  if (!isTauri) hovering.value = true
}

function onPointerLeave() {
  if (!isTauri) hovering.value = false
}

// ===== 拖动 =====

// 按下时的位置，以及按下的点相对球心的偏移（拖动时球不会跳到鼠标正中）
let press: { x: number, y: number, offsetX: number, offsetY: number } | null = null
// 刚拖动完：松开时触发的点击不算
let suppressClick = false

function onOrbPointerDown(event: PointerEvent) {
  if (event.button !== 0) return
  suppressClick = false
  const rect = orbRef.value!.getBoundingClientRect()
  press = {
    x: event.clientX,
    y: event.clientY,
    offsetX: event.clientX - (rect.left + rect.width / 2),
    offsetY: event.clientY - (rect.top + rect.height / 2),
  }
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerUp)
}

function onPointerMove(event: PointerEvent) {
  if (!press) return
  if (!dragging.value) {
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD) return
    // 开始拖动：收起胶囊，只拖着球走
    cancelCollapse()
    expanded.value = false
  }
  dragPoint.value = {
    x: clamp(event.clientX - press.offsetX, 0, windowWidth.value),
    y: clampY(event.clientY - press.offsetY),
  }
}

function stopListening() {
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
  window.removeEventListener('pointercancel', onPointerUp)
}

function onPointerUp() {
  stopListening()
  press = null
  const point = dragPoint.value
  if (!point) return
  // 吸附到较近的一边，记住高度
  sceneStore.dockPosition = {
    side: point.x < windowWidth.value / 2 ? 'left' : 'right',
    y: windowHeight.value > 0 ? point.y / windowHeight.value : sceneStore.dockPosition.y,
  }
  dragPoint.value = null
  suppressClick = true
}

// 点击悬浮球（如触屏上没有悬停）：展开或收起
function onOrbClick() {
  if (suppressClick) {
    suppressClick = false
    return
  }
  cancelCollapse()
  expanded.value = !expanded.value
}

onBeforeUnmount(() => {
  cancelCollapse()
  stopListening()
})
</script>

<template>
  <nav
    class="floating-dock"
    :class="[`side-${side}`, { expanded, dragging, 'tips-below': tipsBelow }]"
    :style="{ left: `${anchor.x}px`, top: `${anchor.y}px` }"
    aria-label="悬浮球"
    @pointerenter="onPointerEnter"
    @pointerleave="onPointerLeave"
    @focusin="onFocusIn"
    @focusout="focused = false"
  >
    <div ref="barRef" class="dock-bar">
      <button
        ref="orbRef"
        class="dock-orb"
        type="button"
        :aria-expanded="expanded"
        aria-label="悬浮球：展开对话与设置，按住可以拖动"
        @pointerdown="onOrbPointerDown"
        @click="onOrbClick"
      >
        <svg class="orb-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M11 3.5c.7 4.3 2.4 6 6.7 6.7-4.3.7-6 2.4-6.7 6.7-.7-4.3-2.4-6-6.7-6.7 4.3-.7 6-2.4 6.7-6.7z" />
          <path d="M18.2 14.6c.3 1.7.9 2.3 2.6 2.6-1.7.3-2.3.9-2.6 2.6-.3-1.7-.9-2.3-2.6-2.6 1.7-.3 2.3-.9 2.6-2.6z" />
        </svg>
      </button>

      <div class="dock-menu">
        <button
          class="dock-button chat"
          :class="{ active: chat.visible }"
          type="button"
          :aria-pressed="chat.visible"
          :aria-label="chat.visible ? '收起对话' : '打开对话'"
          :data-tip="chat.visible ? '收起对话' : '对话'"
          @click="chat.visible = !chat.visible"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20.5 11.6a8.2 8.2 0 0 1-12.1 7.2L3.5 20.5l1.7-4.6A8.2 8.2 0 1 1 20.5 11.6z" />
            <path class="dots" d="M8.5 11.7h.01M12.2 11.7h.01M15.9 11.7h.01" />
          </svg>
        </button>

        <button
          class="dock-button settings"
          :class="{ active: settings.visible }"
          type="button"
          :aria-pressed="settings.visible"
          :aria-label="settings.visible ? '收起设置' : '打开设置'"
          :data-tip="settings.visible ? '收起设置' : '设置'"
          @click="settings.visible = !settings.visible"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
      </div>
    </div>
  </nav>
</template>

<style scoped src="../css/FloatingDock.css"></style>
