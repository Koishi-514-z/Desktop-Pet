import type { Ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import FloatingDock from '@/components/FloatingDock.vue'
import { useSceneStore } from '@/stores/scene'

// 模拟桌面应用：是否运行在 Tauri 中、轮询到的全局鼠标坐标
const desktop = vi.hoisted(() => ({ tauri: false, cursor: null as Ref<{ x: number, y: number } | null> | null }))

vi.mock('@/composables/desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/composables/desktop')>()
  const { ref } = await import('vue')
  const cursor = ref<{ x: number, y: number } | null>(null)
  desktop.cursor = cursor
  return {
    ...actual,
    get isTauri() { return desktop.tauri },
    useDesktopCursor: () => cursor,
  }
})

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }
}

function mountDock() {
  const wrapper = mount(FloatingDock, { attachTo: document.body })
  const dock = wrapper.get('.floating-dock')
  const isExpanded = () => dock.classes().includes('expanded')
  return { wrapper, dock, isExpanded }
}

describe('悬浮球', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    setActivePinia(createPinia())
    desktop.tauri = false
    desktop.cursor!.value = null
  })

  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('浏览器中：鼠标移上去时展开，离开一会儿后才收起，在这之前回来不收起', async () => {
    const { dock, isExpanded } = mountDock()
    expect(isExpanded()).toBe(false)

    await dock.trigger('pointerenter')
    expect(isExpanded()).toBe(true)

    await dock.trigger('pointerleave')
    vi.advanceTimersByTime(399)
    await nextTick()
    expect(isExpanded()).toBe(true)

    await dock.trigger('pointerenter')
    vi.advanceTimersByTime(1000)
    await nextTick()
    expect(isExpanded()).toBe(true)

    await dock.trigger('pointerleave')
    vi.advanceTimersByTime(400)
    await nextTick()
    expect(isExpanded()).toBe(false)
  })

  it('桌面应用中按全局鼠标坐标判断：收起时只有露出的半个悬浮球算，展开后整条胶囊都算', async () => {
    desktop.tauri = true
    const { wrapper, isExpanded } = mountDock()
    // 窗口 1024 × 768：悬浮球一半在窗口外，展开后的胶囊贴着右边
    wrapper.get('.dock-orb').element.getBoundingClientRect = () => rect(1000, 600, 48, 48)
    wrapper.get('.dock-bar').element.getBoundingClientRect = () => rect(860, 600, 152, 48)
    const moveTo = async (x: number, y: number) => {
      desktop.cursor!.value = { x, y }
      await nextTick()
    }

    // 收起时胶囊的其他地方不算，窗口外的那半个球也不算
    await moveTo(900, 620)
    expect(isExpanded()).toBe(false)
    await moveTo(1030, 620)
    expect(isExpanded()).toBe(false)

    await moveTo(1010, 620)
    expect(isExpanded()).toBe(true)
    // 展开后移到按钮之间的空隙也算悬停
    await moveTo(900, 620)
    vi.advanceTimersByTime(1000)
    await nextTick()
    expect(isExpanded()).toBe(true)

    await moveTo(500, 300)
    vi.advanceTimersByTime(400)
    await nextTick()
    expect(isExpanded()).toBe(false)
  })

  it('两个按钮分别打开、收起设置、对话面板；面板打开时按钮高亮', async () => {
    const { wrapper } = mountDock()
    const scene = useSceneStore()
    expect(wrapper.findAll('.dock-button')).toHaveLength(2)

    const settings = wrapper.get('.dock-button.settings')
    await settings.trigger('click')
    expect(scene.settingBoxState.visible).toBe(true)
    expect(settings.classes()).toContain('active')
    expect(settings.attributes('aria-pressed')).toBe('true')
    expect(settings.attributes('data-tip')).toBe('收起设置')

    const chat = wrapper.get('.dock-button.chat')
    await chat.trigger('click')
    expect(scene.interactiveAreaState.visible).toBe(true)
    await chat.trigger('click')
    expect(scene.interactiveAreaState.visible).toBe(false)
    expect(chat.classes()).not.toContain('active')
  })

  describe('拖动', () => {
    // 窗口 1024 × 768，默认停在右边、球心在高度的 90% 处
    function setup() {
      const mounted = mountDock()
      const orb = mounted.wrapper.get('.dock-orb')
      // 收起时球心在右边缘上
      orb.element.getBoundingClientRect = () => rect(1001, 668.2, 46, 46)
      const pointer = (type: string, x: number, y: number) => {
        const event = new MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true })
        ;(type === 'pointerdown' ? orb.element : window).dispatchEvent(event)
        return nextTick()
      }
      const position = () => mounted.dock.attributes('style')
      return { ...mounted, orb, pointer, position }
    }

    it('默认停在右边缘，球心在窗口高度的 90% 处', () => {
      const { dock, position } = setup()
      expect(dock.classes()).toContain('side-right')
      expect(position()).toContain('left: 1024px')
      expect(position()).toContain('top: 691.2px')
    })

    it('按住拖动时球跟着鼠标走（不会跳到鼠标正中），收起胶囊；松开后吸附到较近的一边并记住高度', async () => {
      const { dock, orb, pointer, position, isExpanded } = setup()
      await dock.trigger('pointerenter')
      expect(isExpanded()).toBe(true)

      // 按在球心左边 10px 处
      await pointer('pointerdown', 1014, 691.2)
      await pointer('pointermove', 600, 300)
      expect(dock.classes()).toContain('dragging')
      expect(isExpanded()).toBe(false)
      expect(position()).toContain('left: 610px')
      expect(position()).toContain('top: 300px')

      // 拖到左半边松开：停到左边，记住高度的比例
      await pointer('pointermove', 300, 384)
      await pointer('pointerup', 300, 384)
      expect(dock.classes()).not.toContain('dragging')
      expect(dock.classes()).toContain('side-left')
      expect(position()).toContain('left: 0px')
      expect(position()).toContain('top: 384px')
      expect(useSceneStore().dockPosition).toEqual({ side: 'left', y: 0.5 })
      expect(JSON.parse(localStorage.getItem('settings/scene/dockPosition')!)).toEqual({ side: 'left', y: 0.5 })

      // 松开时触发的点击不算，不会展开
      await orb.trigger('click')
      expect(isExpanded()).toBe(false)
    })

    it('拖到窗口外时停在窗口内，不会跑出上下边缘', async () => {
      const { pointer, position } = setup()
      await pointer('pointerdown', 1024, 691.2)
      await pointer('pointermove', 900, 2000)
      // 球心离底边至少半个球 + 16px
      expect(position()).toContain(`top: ${768 - 23 - 16}px`)
      await pointer('pointerup', 900, 2000)
      expect(useSceneStore().dockPosition.side).toBe('right')
    })

    it('按下后几乎没有移动就松开算点击：展开，再点一次收起', async () => {
      const { orb, pointer, isExpanded, dock } = setup()
      await pointer('pointerdown', 1010, 690)
      await pointer('pointermove', 1012, 692)
      await pointer('pointerup', 1012, 692)
      expect(dock.classes()).not.toContain('dragging')
      await orb.trigger('click')
      expect(isExpanded()).toBe(true)
      await orb.trigger('click')
      expect(isExpanded()).toBe(false)
      expect(useSceneStore().dockPosition).toEqual({ side: 'right', y: 0.9 })
    })
  })
})
