<script setup lang="ts">
import type { PanelRect } from '@/utils/panel-resize'
import type { SettingTabId } from './settings/tabs'
import { useElementSize } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, ref, onMounted, watch } from 'vue'
import ResizeHandles from '@/components/ResizeHandles.vue'
import { DEFAULT_SETTING_PANEL_SIZE, MIN_SETTING_PANEL_SIZE, useSceneStore } from '@/stores/scene'
import { useTasksStore } from '@/stores/tasks'
import { FLOATING_BUTTONS_GAP, fitPanelSize, keepPanelInView, PANEL_MARGIN, viewportSize } from '@/utils/panel-resize'
import { SETTING_TAB_GROUPS, SETTING_TABS } from './settings/tabs'
import ProviderSetting from './settings/ProviderSetting.vue'
import ModelSetting from './settings/ModelSetting.vue'
import Live2dSetting from './settings/Live2dSetting.vue'
import PersonaSetting from './settings/PersonaSetting.vue'
import CharacterSetting from './settings/CharacterSetting.vue'
import SceneSetting from './settings/SceneSetting.vue'
import AgentSetting from './settings/AgentSetting.vue'
import MemorySetting from './settings/MemorySetting.vue'
import ToolSetting from './settings/ToolSetting.vue'
import ProactiveSetting from './settings/ProactiveSetting.vue'
import UsageSetting from './settings/UsageSetting.vue'
import FavoriteSetting from './settings/FavoriteSetting.vue'
import TaskSetting from './settings/TaskSetting.vue'
import ScheduleSetting from './settings/ScheduleSetting.vue'
import KnowledgeSetting from './settings/KnowledgeSetting.vue'

// 面板窄于这个宽度时，侧栏只显示图标（悬停显示页名）
const COMPACT_WIDTH = 600

const sceneStore = useSceneStore()
const tasksStore = useTasksStore()
const state = computed(() => sceneStore.settingBoxState)

// 当前选中的设置分类
const activeTab = ref<SettingTabId>('provider')
const currentTab = computed(() => SETTING_TABS.find((tab) => tab.id === activeTab.value)!)

const panelRef = ref<HTMLElement>()
const contentRef = ref<HTMLElement>()
const tabRefs = new Map<SettingTabId, HTMLElement>()
const { width: panelWidth } = useElementSize(panelRef)
// 还没量到尺寸（隐藏时为 0）时按展开的侧栏显示
const compact = computed(() => panelWidth.value > 0 && panelWidth.value < COMPACT_WIDTH)

// 换页时回到顶部（各页共用同一个滚动区域）
watch(activeTab, () => {
  if (contentRef.value) contentRef.value.scrollTop = 0
})

function setTabRef(id: SettingTabId, el: unknown) {
  if (el instanceof HTMLElement) tabRefs.set(id, el)
  else tabRefs.delete(id)
}

// 上下方向键、Home、End 在页签间切换
function onTabKeydown(event: KeyboardEvent) {
  const index = SETTING_TABS.findIndex((tab) => tab.id === activeTab.value)
  const last = SETTING_TABS.length - 1
  const next = {
    ArrowDown: index === last ? 0 : index + 1,
    ArrowUp: index === 0 ? last : index - 1,
    Home: 0,
    End: last,
  }[event.key]
  if (next === undefined) return
  event.preventDefault()
  activeTab.value = SETTING_TABS[next]!.id
  nextTick(() => tabRefs.get(activeTab.value)?.focus())
}

function pendingTitle() {
  const pending = tasksStore.pending.length
  const overdue = tasksStore.overdueCount
  return overdue ? `${pending} 项未完成，${overdue} 项逾期` : `${pending} 项未完成`
}

// 拖拽状态
const dragging = ref(false)
const dragOffset = ref({ x: 0, y: 0 })

// 面板的位置与尺寸（尺寸是用户调整后记住的；窗口较小时 CSS 会再收缩）
const panelStyle = computed(() => ({
  left: `${state.value.position.x}px`,
  top: `${state.value.position.y}px`,
  width: `${sceneStore.settingPanelSize.width}px`,
  height: `${sceneStore.settingPanelSize.height}px`,
}))

function startDrag(event: PointerEvent) {
  // 按在标题栏的按钮上不拖动
  if ((event.target as Element).closest('button')) return
  dragging.value = true
  dragOffset.value = {
    x: event.clientX - state.value.position.x,
    y: event.clientY - state.value.position.y,
  }
  window.addEventListener('pointermove', onDrag)
  window.addEventListener('pointerup', stopDrag)
}

function onDrag(event: PointerEvent) {
  if (!dragging.value) return
  state.value.position = {
    x: event.clientX - dragOffset.value.x,
    y: event.clientY - dragOffset.value.y,
  }
}

function stopDrag() {
  dragging.value = false
  window.removeEventListener('pointermove', onDrag)
  window.removeEventListener('pointerup', stopDrag)
}

// ===== 拖动边、角调整大小（记住调整后的尺寸，见 ResizeHandles）=====

// 默认摆放时与窗口右边、下边的距离（默认尺寸下与原来的位置一样）
const DEFAULT_PLACEMENT_GAP = { right: 244, bottom: 88 }

function sizeLimits() {
  return { min: MIN_SETTING_PANEL_SIZE, bounds: viewportSize(), margin: PANEL_MARGIN }
}

function applyPanelRect(rect: PanelRect) {
  state.value.position = { x: rect.x, y: rect.y }
  sceneStore.settingPanelSize = { width: rect.width, height: rect.height }
}

// 双击边、角恢复默认尺寸（左上角不动；放不下时往回挪，不挡住右下角的悬浮按钮）
function resetPanelSize() {
  const size = fitPanelSize(DEFAULT_SETTING_PANEL_SIZE, sizeLimits())
  sceneStore.settingPanelSize = size
  state.value.position = keepPanelInView(state.value.position, size, viewportSize(), FLOATING_BUTTONS_GAP)
}

onMounted(() => {
  // 按记住的尺寸摆放；窗口放不下时按收缩后的大小算，标题栏不会跑到窗口外面
  const size = fitPanelSize(sceneStore.settingPanelSize, sizeLimits())
  state.value.position = keepPanelInView({ x: Infinity, y: Infinity }, size, viewportSize(), DEFAULT_PLACEMENT_GAP)
})

onBeforeUnmount(() => {
  window.removeEventListener('pointermove', onDrag)
  window.removeEventListener('pointerup', stopDrag)
})
</script>

<template>
  <!-- 外框负责位置与尺寸：调整大小的手柄跨在面板边缘（面板本身裁掉了溢出的内容，手柄放不进去） -->
  <div v-show="state.visible" class="settings-frame" :style="panelStyle">
    <div ref="panelRef" class="settings-panel" :class="{ compact, dragging }">
      <header class="panel-header" @pointerdown="startDrag">
        <span class="header-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M11 3.5c.7 4.3 2.4 6 6.7 6.7-4.3.7-6 2.4-6.7 6.7-.7-4.3-2.4-6-6.7-6.7 4.3-.7 6-2.4 6.7-6.7z" />
            <path d="M18.2 14.6c.3 1.7.9 2.3 2.6 2.6-1.7.3-2.3.9-2.6 2.6-.3-1.7-.9-2.3-2.6-2.6 1.7-.3 2.3-.9 2.6-2.6z" />
          </svg>
        </span>
        <!-- 换页时标题与说明淡入 -->
        <div :key="activeTab" class="header-text">
          <div class="header-title">
            <span class="header-crumb">设置</span>
            <svg class="header-sep" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
            <span class="header-current">{{ currentTab.label }}</span>
          </div>
          <div class="header-desc" :title="currentTab.desc">{{ currentTab.desc }}</div>
        </div>
        <button class="close-button" title="关闭" aria-label="关闭设置" @click="state.visible = false">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
        </button>
      </header>

      <div class="settings-body">
        <nav class="settings-tabs" role="tablist" aria-orientation="vertical" aria-label="设置分类" @keydown="onTabKeydown">
          <div v-for="group in SETTING_TAB_GROUPS" :key="group.title" class="tab-group" role="presentation">
            <div class="tab-group-title" aria-hidden="true">{{ group.title }}</div>
            <button
              v-for="tab in group.tabs"
              :key="tab.id"
              :ref="(el) => setTabRef(tab.id, el)"
              class="settings-tab"
              :class="{ active: tab.id === activeTab }"
              :data-tab="tab.id"
              role="tab"
              :aria-selected="tab.id === activeTab"
              :tabindex="tab.id === activeTab ? 0 : -1"
              :title="compact ? tab.label : undefined"
              @click="activeTab = tab.id"
            >
              <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path v-for="(d, i) in tab.icon" :key="i" :d="d" />
              </svg>
              <span class="tab-label">{{ tab.label }}</span>
              <!-- 未完成的待办数量，有逾期的为红色 -->
              <span
                v-if="tab.id === 'tasks' && tasksStore.pending.length"
                class="tab-badge"
                :class="{ alert: tasksStore.overdueCount > 0 }"
                :title="pendingTitle()"
              >{{ tasksStore.pending.length }}</span>
            </button>
          </div>
        </nav>

        <section ref="contentRef" class="settings-content" role="tabpanel" :aria-label="currentTab.label">
          <ProviderSetting v-if="activeTab === 'provider'" />
          <ModelSetting v-else-if="activeTab === 'models'" />
          <Live2dSetting v-else-if="activeTab === 'live2d'" />
          <PersonaSetting v-else-if="activeTab === 'persona'" />
          <CharacterSetting v-else-if="activeTab === 'character'" />
          <SceneSetting v-else-if="activeTab === 'scene'" />
          <AgentSetting v-else-if="activeTab === 'agent'" />
          <MemorySetting v-else-if="activeTab === 'memory'" />
          <KnowledgeSetting v-else-if="activeTab === 'knowledge'" />
          <ProactiveSetting v-else-if="activeTab === 'proactive'" />
          <ToolSetting v-else-if="activeTab === 'tools'" />
          <UsageSetting v-else-if="activeTab === 'usage'" />
          <TaskSetting v-else-if="activeTab === 'tasks'" />
          <ScheduleSetting v-else-if="activeTab === 'schedules'" />
          <FavoriteSetting v-else-if="activeTab === 'favorites'" />
        </section>
      </div>
    </div>

    <!-- 拖动边、角调整大小，双击恢复默认尺寸 -->
    <ResizeHandles :min="MIN_SETTING_PANEL_SIZE" @resize="applyPanelRect" @reset="resetPanelSize" />
  </div>
</template>

<style scoped src="../css/SettingBox.css"></style>
