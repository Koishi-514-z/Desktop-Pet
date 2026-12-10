import type { Cubism4InternalModel } from 'pixi-live2d-display/cubism4'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLive2DAtomicMotion } from '@/composables/animation'
import { useLive2dStore } from '@/stores/live2d'

// 背景晃动：视线跟随、呼吸、待机动作分别让头和身体偏离默认值这么多
const FOCUS_ANGLE_X = 10
const BREATH_ANGLE_Z = 5
const IDLE_ANGLE_Y = 6

/**
 * 模拟库中一帧的参数计算（见 pixi-live2d-display 的 Cubism4InternalModel.update）：
 * 待机动作 → afterMotionUpdate → 保存参数 → 视线跟随 → 呼吸（原子动作接在这里）→ 读出这一帧画面用的值 → 还原参数
 */
function createFakeModel() {
  const ids = ['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamEyeLOpen', 'ParamEyeROpen']
  const values = [0, 0, 0, 1, 1]
  const index = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length + 100)
  const listeners: Record<string, (() => void)[]> = {}
  const set = (i: number, value: number, weight = 1) => {
    if (i >= ids.length) return
    values[i] = weight === 1 ? value : values[i]! * (1 - weight) + value * weight
  }

  const coreModel = {
    getParameterCount: () => ids.length,
    getParameterIndex: index,
    getParameterMaximumValue: () => 30,
    getParameterDefaultValue: (i: number) => (ids[i]!.endsWith('Open') ? 1 : 0),
    getParameterValueByIndex: (i: number) => values[i]!,
    setParameterValueByIndex: set,
    addParameterValueByIndex: (i: number, value: number) => set(i, values[i]! + value),
    setParameterValueById: (id: string, value: number, weight = 1) => set(index(id), value, weight),
    addParameterValueById: (id: string, value: number) => set(index(id), values[index(id)]! + value),
  }
  // 模型自带的动作：默认在播放待机动作（优先级 IDLE = 1）
  const motionManager = { state: { currentPriority: 1 } }
  const model = {
    coreModel,
    motionManager,
    on: (event: string, listener: () => void) => { (listeners[event] ??= []).push(listener) },
    updateFocus: () => coreModel.addParameterValueById('ParamAngleX', FOCUS_ANGLE_X),
    updateNaturalMovements: (_dt: number, _now: number) => coreModel.addParameterValueById('ParamAngleZ', BREATH_ANGLE_Z),
  }

  let now = 0
  function frame(dt = 16): Record<string, number> {
    now += dt
    coreModel.setParameterValueById('ParamAngleY', IDLE_ANGLE_Y)
    listeners.afterMotionUpdate?.forEach((listener) => listener())
    const saved = [...values]
    model.updateFocus()
    model.updateNaturalMovements(dt, now)
    const rendered = Object.fromEntries(ids.map((id, i) => [id, values[i]!]))
    values.splice(0, values.length, ...saved)
    return rendered
  }

  return { model: model as unknown as Cubism4InternalModel, frame, motionManager }
}

function run(frame: (dt?: number) => Record<string, number>, ms: number) {
  let last = frame()
  for (let t = 16; t < ms; t += 16) last = frame()
  return last
}

describe('原子动作期间压低背景晃动', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function setup(ducking: number) {
    useLive2dStore().motionDucking = ducking
    const atomicMotion = useLive2DAtomicMotion()
    const { model, frame, motionManager } = createFakeModel()
    atomicMotion.attach(model)
    return { atomicMotion, frame, motionManager }
  }

  it('没有动作时背景照常', () => {
    const { frame } = setup(0.8)
    expect(run(frame, 500)).toMatchObject({ ParamAngleX: FOCUS_ANGLE_X, ParamAngleY: IDLE_ANGLE_Y, ParamAngleZ: BREATH_ANGLE_Z })
  })

  it('做动作时视线跟随、呼吸、待机动作带来的偏离按比例压低，动作结束后慢慢恢复', () => {
    const { atomicMotion, frame } = setup(0.8)
    run(frame, 200)
    atomicMotion.play('close_eyes', { hold: Infinity })

    // 动作开始后很快压低
    const early = run(frame, 300)
    expect(early.ParamAngleX).toBeLessThan(FOCUS_ANGLE_X * 0.4)
    const ducked = run(frame, 1000)
    expect(ducked.ParamAngleX).toBeCloseTo(FOCUS_ANGLE_X * 0.2, 2)
    expect(ducked.ParamAngleY).toBeCloseTo(IDLE_ANGLE_Y * 0.2, 2)
    expect(ducked.ParamAngleZ).toBeCloseTo(BREATH_ANGLE_Z * 0.2, 2)
    // 动作本身不受影响
    expect(ducked.ParamEyeLOpen).toBe(0)

    // 停止后恢复：不会一下子跳回去，最终回到原来的样子
    atomicMotion.stop()
    const releasing = run(frame, 400)
    expect(releasing.ParamAngleX).toBeGreaterThan(FOCUS_ANGLE_X * 0.2)
    expect(releasing.ParamAngleX).toBeLessThan(FOCUS_ANGLE_X * 0.9)
    expect(run(frame, 5000)).toMatchObject({ ParamAngleX: expect.closeTo(FOCUS_ANGLE_X, 2), ParamAngleY: expect.closeTo(IDLE_ANGLE_Y, 2), ParamAngleZ: expect.closeTo(BREATH_ANGLE_Z, 2), ParamEyeLOpen: 1 })
  })

  it('情绪标签等触发的模型自带动作不算背景，不压低（视线跟随、呼吸照样压低）', () => {
    const { atomicMotion, frame, motionManager } = setup(0.8)
    // 优先级 FORCE（3）的动作，这里同样让头抬起 IDLE_ANGLE_Y
    motionManager.state.currentPriority = 3
    atomicMotion.play('close_eyes', { hold: Infinity })
    const values = run(frame, 1000)
    expect(values.ParamAngleY).toBeCloseTo(IDLE_ANGLE_Y, 2)
    expect(values.ParamAngleX).toBeCloseTo(FOCUS_ANGLE_X * 0.2, 2)
  })

  it('压低程度为 0 时不压低', () => {
    const { atomicMotion, frame } = setup(0)
    atomicMotion.play('close_eyes', { hold: Infinity })
    expect(run(frame, 1000)).toMatchObject({ ParamAngleX: FOCUS_ANGLE_X, ParamAngleY: IDLE_ANGLE_Y, ParamAngleZ: BREATH_ANGLE_Z, ParamEyeLOpen: 0 })
  })

  it('动作自己对头部的改动不会被压低', () => {
    const { atomicMotion, frame } = setup(1)
    run(frame, 200)
    atomicMotion.play('head_turn', { direction: 'right', hold: Infinity })
    const values = run(frame, 2000)
    // 背景全部压掉后，只剩下转头本身
    const turned = values.ParamAngleX!
    expect(turned).toBeGreaterThan(5)
    expect(values.ParamAngleY).toBeCloseTo(0, 2)
    expect(values.ParamAngleZ).toBeCloseTo(0, 2)
  })
})
