import type { ScreenGuide } from '@/guide/types'
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { setPassthroughRegions } from '@/composables/desktop'
import { intersection } from '@/guide/geometry'
import { useSceneStore } from '@/stores/scene'

// 类型在 guide/types.ts 中（Agent 也要用到）
export type { GuideMarker, ScreenGuide } from '@/guide/types'

/** 标注在屏幕上保留多久 */
export const GUIDE_DURATION = 3 * 60_000

/**
 * 屏幕指引：当前画在屏幕上的箭头、高亮框与说明（见 ScreenGuide.vue），由「屏幕指引」技能显示。
 * 显示期间要操作的位置一定穿透鼠标（桌宠挡在上面时点击也落到下方的程序上）；对话面板挡住了要操作的位置时暂时收起，
 * 标注消失后再打开
 */
export const useGuideStore = defineStore('guide', () => {
  const sceneStore = useSceneStore()
  const current = ref<ScreenGuide | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined
  // 显示标注时收起了对话面板，标注消失后要重新打开
  let panelHidden = false

  /** 对话面板是否挡住了某个要操作的位置 */
  function panelCovers(guide: ScreenGuide): boolean {
    const state = sceneStore.interactiveAreaState
    if (!state.visible) return false
    const panel = { ...state.position, ...sceneStore.chatPanelSize }
    return guide.steps.some((step) => step.rect && intersection(step.rect, panel))
  }

  function show(guide: ScreenGuide) {
    clearTimeout(timer)
    if (panelCovers(guide)) {
      sceneStore.interactiveAreaState.visible = false
      panelHidden = true
    }
    current.value = guide
    timer = setTimeout(dismiss, GUIDE_DURATION)
  }

  function dismiss() {
    clearTimeout(timer)
    current.value = null
    if (panelHidden) {
      sceneStore.interactiveAreaState.visible = true
      panelHidden = false
    }
  }

  // 要操作的位置一定穿透鼠标
  watch(current, (guide) => setPassthroughRegions(guide?.steps.flatMap((step) => (step.rect ? [step.rect] : [])) ?? []))

  return { current, show, dismiss }
})
