import type { Cubism4InternalModel, InternalModel } from 'pixi-live2d-display/cubism4'

import { randomSaccadeInterval } from '@/utils/eye-motions'
import { lerp, randFloat, clamp } from '@/utils/math'
import { useLive2dStore } from '@/stores/live2d'
import { type AtomicMotionParameterReader, createAtomicMotionPlayer } from '@/live2d/atomic-motions'


// 做原子动作时压低的「背景」：头部与身体的角度。呼吸、视线跟随、待机动作一直在让头和身体晃，
// 幅度与点头、歪头差不多，会把动作淹没
const DUCKED_PARAMETERS = ['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ']
// 压低、恢复背景的快慢（时间常数，毫秒）：动作开始时很快安静下来，结束后慢慢恢复
const DUCK_ATTACK_MS = 120
const DUCK_RELEASE_MS = 600
// 库中待机动作的优先级（MotionPriority.IDLE；没有动作时为 NONE = 0）。直接写数值，免得为了一个枚举在运行时加载整个库
const MOTION_PRIORITY_IDLE = 1

/**
 * Live2D 模型的原子动作（点头、眨眼、微笑等，见 live2d/atomic-motions.ts）
 *
 * 在库每帧参数计算的中途作用到参数上：动作、表情、眨眼、视线、呼吸之后，物理之前。
 * 因此会叠加在待机动作之上，头发等物理部件也会跟着摆动；覆盖类的轨迹能盖过自动眨眼、视线跟随与口型同步。
 * 每帧结束时库会把参数还原成动作计算后的值，叠加不会越积越多。
 *
 * 做动作期间按设置（motionDucking）压低背景：视线跟随、呼吸对头部与身体角度的影响按比例缩小，
 * 待机动作摆出的角度按比例拉回默认值（情绪标签等触发的模型自带动作不算背景，不压低）
 */
export function useLive2DAtomicMotion() {
  const live2dStore = useLive2dStore()
  const player = createAtomicMotionPlayer()

  // 接到新加载的模型上：包装它的 updateFocus（视线跟随）与 updateNaturalMovements（呼吸，紧接着就是物理）
  function attach(model: Cubism4InternalModel) {
    player.reset()
    const coreModel = model.coreModel
    const count = coreModel.getParameterCount()
    const reader: AtomicMotionParameterReader = {
      max: (id) => {
        const index = coreModel.getParameterIndex(id)
        // 模型没有的参数，库会分配一个超出范围的序号
        return index < count ? coreModel.getParameterMaximumValue(index) : undefined
      },
    }

    // 要压低的参数（模型没有的不管）、它们的默认值，以及每帧待机动作算出的值
    const ducked = DUCKED_PARAMETERS.map((id) => coreModel.getParameterIndex(id)).filter((index) => index < count)
    const defaults = ducked.map((index) => coreModel.getParameterDefaultValue(index))
    const motionValues = ducked.map((index) => coreModel.getParameterValueByIndex(index))
    // 这一帧模型自带的动作是不是待机动作（或者没有动作）：只有待机动作算背景
    let idleMotion = true
    // 当前压低的程度（0~1），每帧向目标缓动
    let duck = 0

    model.on('afterMotionUpdate', () => {
      idleMotion = model.motionManager.state.currentPriority <= MOTION_PRIORITY_IDLE
      ducked.forEach((index, i) => { motionValues[i] = coreModel.getParameterValueByIndex(index) })
    })

    // 执行 step，它对要压低的参数造成的改动按压低的程度缩小
    function scaled(step: () => void) {
      if (duck <= 0) return step()
      const before = ducked.map((index) => coreModel.getParameterValueByIndex(index))
      step()
      ducked.forEach((index, i) => {
        const after = coreModel.getParameterValueByIndex(index)
        coreModel.setParameterValueByIndex(index, before[i]! + (after - before[i]!) * (1 - duck))
      })
    }

    const updateFocus = model.updateFocus.bind(model)
    model.updateFocus = () => scaled(updateFocus)

    const updateNaturalMovements = model.updateNaturalMovements.bind(model)
    model.updateNaturalMovements = (dt, now) => {
      scaled(() => updateNaturalMovements(dt, now))
      // 待机动作摆出的角度拉回默认值
      if (duck > 0 && idleMotion) {
        ducked.forEach((index, i) => coreModel.addParameterValueByIndex(index, (defaults[i]! - motionValues[i]!) * duck))
      }

      const frame = player.update(now, reader)
      for (const [id, { value, weight }] of Object.entries(frame.set)) {
        coreModel.setParameterValueById(id, value, weight)
      }
      for (const [id, value] of Object.entries(frame.add)) {
        coreModel.addParameterValueById(id, value)
      }

      // 按动作的活跃程度更新压低的程度（下一帧生效）：动作开始时很快压低，结束后慢慢恢复
      const target = player.activity() * clamp(live2dStore.motionDucking, 0, 1)
      const tau = target > duck ? DUCK_ATTACK_MS : DUCK_RELEASE_MS
      duck += (target - duck) * (1 - Math.exp(-Math.max(dt, 0) / tau))
    }
  }

  return {
    attach,
    play: player.play,
    stop: player.stop,
    isPlaying: player.isPlaying,
  }
}


// Live2D 模型的眼球扫视与跟随
export function useLive2DEyeFocus() {
  const live2dStore = useLive2dStore()

  // 下一次触发扫视的时间点（毫秒）
  let nextSaccadeAfter = -1
  // 当前眼球注视的目标坐标 [x, y]，范围约为 [-1, 1]
  let focusTarget: [number, number] = [0, 0]
  // 上一次扫视发生的时间点（毫秒）
  let lastSaccadeAt = -1

  // 当前缓动后的视线焦点坐标，逐帧向 focusTarget 靠近后写入 focusController
  let currentFocus: [number, number] = [0, 0]

  function idleUpdate(model: InternalModel, now: number) {
    // 到达下次扫视时间，或时间发生回退（如重新开始计时）时，重新生成扫视目标
    if (now >= nextSaccadeAfter || now < lastSaccadeAt) {
      focusTarget = [randFloat(-1, 1), randFloat(-1, 1)]
      lastSaccadeAt = now
      nextSaccadeAfter = now + (randomSaccadeInterval())
    }

    // 视线焦点自行缓动后，以 instant 模式写入 focusController，
    // 避免其自带的缓动（速度过快）与此处叠加
    currentFocus = [
      lerp(currentFocus[0], focusTarget[0], live2dStore.focusLerpFactorIdle),
      lerp(currentFocus[1], focusTarget[1], live2dStore.focusLerpFactorIdle),
    ]
    model.focusController.focus(currentFocus[0], currentFocus[1], true)

    // 每帧将眼球参数缓动到当前的扫视目标
    const coreModel = model.coreModel as any
    coreModel.setParameterValueById('ParamEyeBallX', currentFocus[0])
    coreModel.setParameterValueById('ParamEyeBallY', currentFocus[1])
  }

  // 鼠标移动时，缓动跟随鼠标对应的目标坐标 [x, y]
  function mouseMoveUpdate(model: InternalModel, target: [number, number]) {
    // 同步更新扫视状态，避免空闲扫视与鼠标跟随之间出现跳
    focusTarget = target
    lastSaccadeAt = -1
    nextSaccadeAfter = -1

    // 视线焦点自行缓动后，以 instant 模式写入 focusController，原因同 idleUpdate
    currentFocus = [
      lerp(currentFocus[0], target[0], live2dStore.focusLerpFactorMouse),
      lerp(currentFocus[1], target[1], live2dStore.focusLerpFactorMouse),
    ]
    model.focusController.focus(currentFocus[0], currentFocus[1], true)

    // 每帧将眼球参数缓动到鼠标对应的目标
    const coreModel = model.coreModel as any
    coreModel.setParameterValueById('ParamEyeBallX', currentFocus[0])
    coreModel.setParameterValueById('ParamEyeBallY', currentFocus[1])
  }

  // 重置眼球扫视状态，停止扫视并重置焦点
  function resetFocus(model: InternalModel) {
    const coreModel = model.coreModel as any
    lastSaccadeAt = -1
    nextSaccadeAfter = -1
    focusTarget = [0, 0]
    currentFocus = [0, 0]
    model.focusController.focus(0, 0)
    coreModel.setParameterValueById('ParamEyeBallX', 0)
    coreModel.setParameterValueById('ParamEyeBallY', 0)
  }

  return { 
    idleUpdate, 
    mouseMoveUpdate, 
    resetFocus 
  }
}
