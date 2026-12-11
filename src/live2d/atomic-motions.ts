/**
 * 原子动作：不依赖模型自带的动作文件，直接对模型的基本参数（头部角度、眼睛开合、眉毛、嘴型等）做插值，
 * 实现点头、眨眼、微笑这类简单动作。只用到 Cubism 的标准参数，所有模型通用（模型没有的参数会被库忽略）。
 *
 * - 类型与轨迹工具：atomic-motion-core.ts
 * - 所有动作的定义：atomic-motion-library.ts
 * - 本文件：播放器。每帧算出各参数的变化，由调用方作用到模型上（见 composables/animation.ts），
 *   所以原子动作会叠加在待机动作、视线跟随之上，而不是替换它们
 *
 * 一次播放分三段：
 * 1. 动作本身（duration）：按轨迹插值
 * 2. 保持（hold）：停在最后的姿态。歪头、闭眼这类「摆姿势」的动作靠它停留一会儿，其余动作为 0。
 *    定义了保持阶段的微动（sustain）的动作，期间再叠加上轻微的摆动，不会僵住
 * 3. 恢复（recovery）：从最后的姿态插值回空闲状态。中途被打断时从当前姿态开始恢复
 *
 * 多个动作可以同时播放（如一边点头一边微笑）；新动作只会打断用到相同主要参数的动作，辅助参数不算
 */
import type { AtomicMotionCategory, AtomicMotionDefinition, AtomicMotionOptions, TrackContext } from './atomic-motion-core'
import { ATOMIC_MOTION_CATEGORIES } from './atomic-motion-core'
import { ATOMIC_MOTIONS, type AtomicMotionName } from './atomic-motion-library'
import { clamp, easeInOutSine, lerp } from '@/utils/math'

export * from './atomic-motion-core'
export { ATOMIC_MOTIONS, type AtomicMotionName } from './atomic-motion-library'

/** 按分类整理的动作列表，供界面展示 */
export const atomicMotionGroups = ATOMIC_MOTION_CATEGORIES.map((category) => ({
  ...category,
  motions: (Object.entries(ATOMIC_MOTIONS) as [AtomicMotionName, AtomicMotionDefinition][])
    .filter(([, definition]) => definition.category === category.id)
    .map(([name, definition]) => ({ name, label: definition.label })),
}))

export function atomicMotionsOf(category: AtomicMotionCategory) {
  return atomicMotionGroups.find((group) => group.id === category)?.motions ?? []
}

/**
 * 一帧中各参数的变化。作用到模型上时先处理 set 再处理 add：
 * - set：参数 = lerp(原有的值, value, weight)
 * - add：参数 += 偏移量
 */
export interface AtomicMotionFrame {
  set: Record<string, { value: number, weight: number }>
  add: Record<string, number>
}

/** 读取模型参数，供「睁到最大」这类轨迹使用 */
export interface AtomicMotionParameterReader {
  /** 模型没有这个参数时返回 undefined */
  max: (id: string) => number | undefined
}

// 播放时生成的随机数个数（视线游移用到 6 个）
const RANDOM_COUNT = 6

interface ActiveMotion {
  name: AtomicMotionName
  definition: AtomicMotionDefinition
  intensity: number
  duration: number
  hold: number
  side: 1 | -1
  random: number[]
  target?: { x: number, y: number }
  /** 第一次 update 时才记下开始时间，因为播放请求与模型的时间不在同一个时钟上 */
  startAt?: number
  /** 最近一帧的结果，被打断时从这里开始恢复 */
  frame: AtomicMotionFrame
}

interface RecoveringLayer {
  from: AtomicMotionFrame
  duration: number
  startAt?: number
}

function emptyFrame(): AtomicMotionFrame {
  return { set: {}, add: {} }
}

function isEmptyFrame(frame: AtomicMotionFrame) {
  return Object.keys(frame.set).length === 0 && Object.keys(frame.add).length === 0
}

/**
 * 把一层覆盖叠到已有的覆盖之上，合成一个等效的 (value, weight)：
 * 先 lerp 到 (T, W)，再 lerp 到 (t, w)，等价于直接 lerp 到合成后的结果
 */
function blendSet(frame: AtomicMotionFrame, id: string, value: number, weight: number) {
  if (weight <= 0) return
  const prev = frame.set[id]
  if (!prev) {
    frame.set[id] = { value, weight }
    return
  }
  const combined = 1 - (1 - prev.weight) * (1 - weight)
  frame.set[id] = {
    value: (prev.value * prev.weight * (1 - weight) + value * weight) / combined,
    weight: combined,
  }
}

function addTo(frame: AtomicMotionFrame, id: string, value: number) {
  frame.add[id] = (frame.add[id] ?? 0) + value
}

export function createAtomicMotionPlayer() {
  let active: ActiveMotion[] = []
  let recovering: RecoveringLayer[] = []
  // 最近一帧动作的活跃程度（见 activity）
  let lastActivity = 0

  // 把动作当前的姿态交给恢复层，逐渐插值回空闲状态
  function release(motion: ActiveMotion) {
    if (isEmptyFrame(motion.frame)) return
    recovering.push({ from: motion.frame, duration: motion.definition.recovery })
  }

  /**
   * 播放原子动作。正在播放、且用到相同主要参数的动作会被打断，从当前姿态恢复；其余动作继续
   * （辅助参数不算）。找不到这个动作时返回 false
   */
  function play(name: AtomicMotionName, options: AtomicMotionOptions = {}): boolean {
    const definition: AtomicMotionDefinition | undefined = ATOMIC_MOTIONS[name]
    if (!definition) return false

    const ids = Object.keys(definition.tracks)
    active = active.filter((motion) => {
      const conflict = Object.keys(motion.definition.tracks).some((id) => ids.includes(id))
      if (conflict) release(motion)
      return !conflict
    })

    let side: 1 | -1
    if (options.direction === 'left') side = -1
    else if (options.direction === 'right') side = 1
    else side = Math.random() < 0.5 ? -1 : 1

    active.push({
      name,
      definition,
      intensity: Math.max(0, options.intensity ?? 1),
      duration: Math.max(1, options.duration ?? definition.duration),
      hold: Math.max(0, options.hold ?? definition.hold ?? 0),
      side,
      random: Array.from({ length: RANDOM_COUNT }, Math.random),
      target: options.target,
      frame: emptyFrame(),
    })
    return true
  }

  /** 停止指定的动作（不指定时停止全部），插值恢复到空闲状态 */
  function stop(name?: AtomicMotionName) {
    active = active.filter((motion) => {
      const match = name === undefined || motion.name === name
      if (match) release(motion)
      return !match
    })
  }

  // 立即清空所有动作，不做恢复（切换模型时用）
  function reset() {
    active = []
    recovering = []
    lastActivity = 0
  }

  function evaluate(motion: ActiveMotion, elapsed: number, reader?: AtomicMotionParameterReader): AtomicMotionFrame {
    const { definition, intensity, duration } = motion
    // 保持阶段进度停在 1，即停在最后的姿态
    const progress = clamp(elapsed / duration, 0, 1)
    const fadeIn = definition.fadeIn ? easeInOutSine(clamp(elapsed / definition.fadeIn, 0, 1)) : 1
    const context: TrackContext = {
      side: motion.side,
      elapsed: Math.min(elapsed, duration),
      random: motion.random,
      target: motion.target,
      max: (id, fallback) => reader?.max(id) ?? fallback,
    }

    const frame = emptyFrame()
    for (const [id, track] of Object.entries(definition.tracks)) {
      if (typeof track === 'function') {
        frame.add[id] = track(progress, context) * intensity * fadeIn
      }
      else {
        const weight = clamp(track.weight(progress, context) * intensity * fadeIn, 0, 1)
        frame.set[id] = { value: track.set(progress, context), weight }
      }
    }
    for (const [id, accent] of Object.entries(definition.accents ?? {})) {
      addTo(frame, id, accent(progress, context) * intensity * fadeIn)
    }
    // 保持阶段的微动：从保持开始时的 0 渐入
    const holding = elapsed - duration
    if (holding > 0 && definition.sustain) {
      for (const [id, curve] of Object.entries(definition.sustain)) addTo(frame, id, curve(holding, context) * intensity)
    }
    return frame
  }

  /**
   * 计算 now（毫秒）这一帧各参数的变化。now 只需单调递增，与哪个时钟无关。
   * reader 用于读取参数的最大值；不提供时按轨迹给的默认值
   */
  function update(now: number, reader?: AtomicMotionParameterReader): AtomicMotionFrame {
    const result = emptyFrame()
    let activity = 0

    // 先处理恢复层（较早的动作），再处理正在播放的动作，后者叠在上面
    recovering = recovering.filter((layer) => {
      layer.startAt ??= now
      const t = layer.duration > 0 ? clamp((now - layer.startAt) / layer.duration, 0, 1) : 1
      if (t >= 1) return false
      const k = easeInOutSine(t)
      activity = Math.max(activity, 1 - k)
      for (const [id, { value, weight }] of Object.entries(layer.from.set)) blendSet(result, id, value, lerp(weight, 0, k))
      for (const [id, from] of Object.entries(layer.from.add)) addTo(result, id, lerp(from, 0, k))
      return true
    })

    active = active.filter((motion) => {
      motion.startAt ??= now
      const elapsed = now - motion.startAt
      motion.frame = evaluate(motion, elapsed, reader)
      if (motion.intensity > 0) activity = 1

      if (elapsed >= motion.duration + motion.hold) {
        // 播放完毕：最后的姿态交给恢复层，从下一帧开始恢复。这一帧仍按最后的姿态输出，不会跳变
        release(motion)
      }
      for (const [id, { value, weight }] of Object.entries(motion.frame.set)) blendSet(result, id, value, weight)
      for (const [id, value] of Object.entries(motion.frame.add)) addTo(result, id, value)
      return elapsed < motion.duration + motion.hold
    })

    lastActivity = activity
    return result
  }

  return {
    play,
    stop,
    reset,
    update,
    /** 是否有动作正在播放（含保持阶段，不含恢复阶段）；指定名称时只看这个动作 */
    isPlaying: (name?: AtomicMotionName) => active.some((motion) => name === undefined || motion.name === name),
    /**
     * 最近一次 update 时动作的活跃程度（0~1）：有动作正在播放（含保持阶段）为 1，只剩恢复中的动作时随恢复逐渐降到 0。
     * 用来在做动作时压低呼吸、视线跟随等背景晃动（见 composables/animation.ts）
     */
    activity: () => lastActivity,
  }
}

export type AtomicMotionPlayer = ReturnType<typeof createAtomicMotionPlayer>
