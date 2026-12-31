import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

// 没有 WebGL，PIXI 与模型换成模拟的：只保留显示 / 隐藏用得到的部分
const pixi = vi.hoisted(() => {
  type Handler = (event?: unknown) => void
  const emitter = () => {
    const handlers = new Map<string, Handler>()
    return {
      on: (name: string, handler: Handler) => void handlers.set(name, handler),
      off: (name: string) => void handlers.delete(name),
      emit: (name: string, event?: unknown) => handlers.get(name)?.(event),
    }
  }
  const app = {
    renderer: {
      width: 800,
      height: 600,
      resolution: 1,
      view: { height: 600 },
      resize: () => {},
      framebuffer: { bind: () => {} },
      // 鼠标所在的位置总是有模型的像素
      gl: { readPixels: (...args: unknown[]) => void (args[6] as Uint8Array).fill(255) },
    },
    screen: {},
    stage: { ...emitter(), interactive: false, hitArea: null, addChild: () => {}, removeChild: () => {} },
    ticker: {
      maxFPS: 0,
      callbacks: [] as (() => void)[],
      add: (callback: () => void) => void app.ticker.callbacks.push(callback),
      remove: () => {},
    },
    view: undefined as unknown as HTMLCanvasElement,
    destroy: () => {},
  }
  const position = { x: 0, y: 0, set: (x: number, y: number) => Object.assign(position, { x, y }) }
  const model = {
    ...emitter(),
    width: 100,
    height: 100,
    scale: { x: 1, y: 1, set: () => {} },
    position,
    anchor: { set: () => {} },
    getBounds: () => ({ contains: () => true }),
    expression: async () => {},
    motion: async () => {},
    destroy: () => {},
    internalModel: {
      ...emitter(),
      settings: {},
      coreModel: { setParameterValueById: () => {} },
      motionManager: { ...emitter(), definitions: {}, groups: { idle: 'Idle' }, state: { currentPriority: 0, reservePriority: 0 } },
    },
  }
  return { app, model }
})
vi.mock('pixi.js', () => ({
  Application: function () {
    pixi.app.view = document.createElement('canvas')
    return pixi.app
  },
  Ticker: {},
  settings: {},
  MIPMAP_MODES: { ON: 1 },
  UPDATE_PRIORITY: { UTILITY: -50 },
}))
vi.mock('pixi-live2d-display/cubism4', () => ({
  Live2DModel: { registerTicker: () => {}, from: async () => pixi.model },
  MotionPriority: { NONE: 0, IDLE: 1, NORMAL: 2, FORCE: 3 },
  SoundManager: { volume: 0 },
}))
vi.mock('@/utils/live2d-mask-patch', () => ({ patchLive2dMaskLimit: () => {} }))
vi.mock('@/utils/live2d-physics-patch', () => ({ patchLive2dPhysics: () => {} }))
vi.mock('@/composables/animation', () => ({
  useLive2DAtomicMotion: () => ({ attach: () => {}, play: () => {}, stop: () => {} }),
  useLive2DEyeFocus: () => ({ idleUpdate: () => {}, mouseMoveUpdate: () => {}, resetFocus: () => {} }),
}))

// 当作在桌面窗口中运行：记下模型注册的命中判断，鼠标停在模型上
const desktop = vi.hoisted(() => ({ hitTest: null as ((x: number, y: number) => boolean) | null }))
vi.mock('@/composables/desktop', async (importOriginal) => {
  const { ref } = await import('vue')
  return {
    ...await importOriginal<typeof import('@/composables/desktop')>(),
    isTauri: true,
    useDesktopCursor: () => ref({ x: 50, y: 50 }),
    setModelHitTester: (tester: typeof desktop.hitTest) => {
      desktop.hitTest = tester
    },
  }
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => {} }))
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }))

import Live2dModel from '@/components/Live2dModel.vue'
import { useLive2dStore } from '@/stores/live2d'
import { useSceneStore } from '@/stores/scene'

const frame = () => pixi.app.ticker.callbacks.forEach((callback) => callback())
const pointerAt = (x: number, y: number) => ({ data: { global: { x, y } } })

describe('用快捷键隐藏模型', () => {
  let wrapper: ReturnType<typeof mount>

  beforeEach(async () => {
    localStorage.clear()
    setActivePinia(createPinia())
    pixi.app.ticker.callbacks = []
    wrapper = mount(Live2dModel)
    await flushPromises()
  })

  afterEach(() => {
    wrapper.unmount()
  })

  it('只隐藏画面，模型不卸载；隐藏期间降低帧率，重新显示后恢复成设置的帧率', async () => {
    const scene = useSceneStore()
    const destroy = vi.spyOn(pixi.model, 'destroy')
    scene.maxFPS = 120
    await nextTick()
    expect(pixi.app.ticker.maxFPS).toBe(120)
    expect(wrapper.classes()).not.toContain('hidden')

    scene.modelVisible = false
    await nextTick()
    expect(wrapper.classes()).toContain('hidden')
    expect(pixi.app.ticker.maxFPS).toBe(10)
    // 隐藏时在设置中改了帧率：先不生效
    scene.maxFPS = 60
    await nextTick()
    expect(pixi.app.ticker.maxFPS).toBe(10)

    scene.modelVisible = true
    await nextTick()
    expect(wrapper.classes()).not.toContain('hidden')
    expect(pixi.app.ticker.maxFPS).toBe(60)
    expect(destroy).not.toHaveBeenCalled()
  })

  it('隐藏后，模型原来的位置不再响应鼠标（点击落到下方的程序上）', () => {
    const scene = useSceneStore()
    frame()
    expect(desktop.hitTest!(50, 50)).toBe(true)

    scene.modelVisible = false
    expect(desktop.hitTest!(50, 50)).toBe(false)
    frame()
    expect(desktop.hitTest!(50, 50)).toBe(false)

    scene.modelVisible = true
    expect(desktop.hitTest!(50, 50)).toBe(true)
  })

  it('正在拖拽时隐藏：停在当前位置，之后移动鼠标不再带着它走', async () => {
    const scene = useSceneStore()
    const live2d = useLive2dStore()
    const { x, y } = pixi.model.position
    pixi.app.stage.emit('pointerdown', pointerAt(x, y))
    pixi.app.stage.emit('pointermove', pointerAt(x + 30, y + 20))
    pixi.app.stage.emit('pointermove', pointerAt(x + 40, y + 20))

    scene.modelVisible = false
    await nextTick()
    expect(live2d.position).toEqual({ x: x + 40, y: y + 20 })

    pixi.app.stage.emit('pointermove', pointerAt(x + 300, y + 300))
    expect(pixi.model.position).toMatchObject({ x: x + 40, y: y + 20 })
  })
})
