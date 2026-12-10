import { describe, expect, it } from 'vitest'
import {
  ATOMIC_MOTIONS,
  type AtomicMotionFrame,
  type AtomicMotionName,
  type AtomicMotionParameterReader,
  type AtomicMotionPlayer,
  atomicMotionGroups,
  combine,
  createAtomicMotionPlayer,
  type Curve,
  dip,
  keyframes,
  type SetTrack,
  type TrackContext,
} from '@/live2d/atomic-motions'
import { easeFastSlow, lerp } from '@/utils/math'

const nod = ATOMIC_MOTIONS.nod
const allNames = Object.keys(ATOMIC_MOTIONS) as AtomicMotionName[]

// 模型参数在没有原子动作时的值：眼睛半睁、嘴巴微张，
// 这样覆盖到 0 或 1 的动作（闭眼、睁眼、闭嘴等）都能看出变化
const BASE: Record<string, number> = {
  ParamEyeLOpen: 0.6,
  ParamEyeROpen: 0.6,
  // 与闭嘴（0）、微微张嘴、张嘴的目标值都不同
  ParamMouthOpenY: 0.1,
}

const reader: AtomicMotionParameterReader = {
  max: (id) => (id.endsWith('Open') ? 2 : 1),
}

// 把一帧的变化作用到 BASE 上，得到参数最终的值（与 composables/animation.ts 中的顺序一致）
function apply(frame: AtomicMotionFrame): Record<string, number> {
  const values: Record<string, number> = { ...BASE }
  for (const [id, { value, weight }] of Object.entries(frame.set)) values[id] = lerp(values[id] ?? 0, value, weight)
  for (const [id, value] of Object.entries(frame.add)) values[id] = (values[id] ?? 0) + value
  return values
}

// 从 start 开始，每隔 step 毫秒取一帧，直到 end（含），返回每帧参数最终的值
function sample(player: AtomicMotionPlayer, start: number, end: number, step = 10) {
  const frames: Record<string, number>[] = []
  for (let now = start; now <= end; now += step) frames.push(apply(player.update(now, reader)))
  return frames
}

describe('轨迹工具', () => {
  it('dip 两端为 0，在 peak 处到达 1', () => {
    expect(dip(0, 0.35)).toBe(0)
    expect(dip(1, 0.35)).toBe(0)
    expect(dip(0.35, 0.35)).toBeCloseTo(1, 6)
    expect(dip(0.5)).toBeCloseTo(1, 6)
  })

  it('快起慢停：在 half 处完成一半，两端速度为 0', () => {
    expect(easeFastSlow(0)).toBe(0)
    expect(easeFastSlow(1)).toBeCloseTo(1, 9)
    expect(easeFastSlow(0.3)).toBeCloseTo(0.5, 9)
    expect(easeFastSlow(0.4, 0.4)).toBeCloseTo(0.5, 9)
    const h = 1e-6
    expect(easeFastSlow(h) / h).toBeLessThan(0.1)
    expect((1 - easeFastSlow(1 - h)) / h).toBeLessThan(0.1)
  })

  it('keyframes 经过每个关键帧，超出范围时取两端的值；默认快起慢收：离开静止位置快，回到静止位置缓入缓出', () => {
    const curve = keyframes([[0, 0], [0.5, 2], [1, 1]])
    expect(curve(-1)).toBe(0)
    expect(curve(0.5)).toBe(2)
    // 0 → 2 幅度变大：快起慢停，这一段的 30% 处就走完一半
    expect(curve(0.15)).toBeCloseTo(1, 6)
    // 2 → 1 幅度变小：缓入缓出，正中间走完一半
    expect(curve(0.75)).toBeCloseTo(1.5, 6)
    expect(curve(1)).toBe(1)
    expect(curve(2)).toBe(1)
    // 指定了缓动时按指定的
    expect(keyframes([[0, 0], [1, 2, (t) => t]])(0.25)).toBeCloseTo(0.5, 6)
  })

  it('按分类整理的列表包含全部动作，没有遗漏或重复', () => {
    const listed = atomicMotionGroups.flatMap((group) => group.motions.map((motion) => motion.name))
    expect(listed.sort()).toEqual([...allNames].sort())
  })
})

describe('组合动作', () => {
  const context = (side: 1 | -1 = 1): TrackContext => ({ side, elapsed: 0, random: [], max: (_, fallback) => fallback })
  const value = (curve: Curve | undefined, p: number, side: 1 | -1 = 1) => curve!(p, context(side))

  it('时长默认到最后一个动作做完；每个动作晚 delay 开始，按自己的时长做完后停在最后的姿态', () => {
    const motion = combine({ label: '测试', hold: 500, recovery: 700 }, [
      { motion: ATOMIC_MOTIONS.head_tilt },
      { motion: ATOMIC_MOTIONS.head_lower, delay: 400 },
    ])
    // head_tilt 500 毫秒，head_lower 600 毫秒、晚 400 毫秒开始
    expect(motion).toMatchObject({ category: 'compound', duration: 1000, hold: 500, recovery: 700 })
    const lowerAt = (time: number) => value(motion.tracks.ParamAngleY as Curve, time / 1000)
    const tiltAt = (time: number) => value(motion.tracks.ParamAngleZ as Curve, time / 1000, -1)
    expect(lowerAt(400)).toBe(0)
    expect(lowerAt(700)).toBeCloseTo(value(ATOMIC_MOTIONS.head_lower.tracks.ParamAngleY as Curve, 0.5), 6)
    expect(lowerAt(1000)).toBeCloseTo(-18, 6)
    // head_tilt 在 500 毫秒做完，之后停在歪头的姿态
    expect(tiltAt(250)).toBeCloseTo(value(ATOMIC_MOTIONS.head_tilt.tracks.ParamAngleZ as Curve, 0.5, -1), 6)
    expect(tiltAt(800)).toBeCloseTo(15, 6)
  })

  it('同一个参数的偏移量相加；在任一动作中是主要参数的，在组合动作中也是主要参数', () => {
    const motion = combine({ label: '测试', recovery: 500 }, [
      { motion: ATOMIC_MOTIONS.head_lower },
      { motion: ATOMIC_MOTIONS.smile },
    ])
    // ParamAngleY：低头（主要）-18 + 微笑（辅助）+2
    expect(value(motion.tracks.ParamAngleY as Curve, 1)).toBeCloseTo(-16, 6)
    expect(Object.keys(motion.tracks).sort()).toEqual(['ParamAngleY', 'ParamMouthForm'])
    // 只在辅助参数中出现的仍是辅助参数
    expect(value(motion.accents!.ParamBodyAngleY, 1)).toBeCloseTo(-3, 6)
    expect(value(motion.accents!.ParamMouthOpenY, 1)).toBeCloseTo(0.15, 6)
  })

  it('强度缩放偏移量与覆盖轨迹的权重（目标值不变）；mirror 的动作方向相反', () => {
    const motion = combine({ label: '测试', recovery: 500 }, [
      { motion: ATOMIC_MOTIONS.head_turn, intensity: 0.5 },
      { motion: ATOMIC_MOTIONS.look_away, intensity: 0.5, mirror: true },
    ])
    expect(value(motion.tracks.ParamAngleX as Curve, 1)).toBeCloseTo(12.5 - 6, 6)
    const gaze = motion.tracks.ParamEyeBallX as SetTrack
    expect(value(gaze.set, 1)).toBeCloseTo(-0.8, 6)
    expect(value(gaze.weight, 1)).toBeCloseTo(0.5, 6)
    // 覆盖轨迹所在的参数上的叠加量（转头时眼睛先到位）放进辅助参数，先覆盖再叠加
    expect(value(motion.accents!.ParamEyeBallX, 1)).toBeCloseTo(0.25, 6)
  })

  it('同一个参数有两条覆盖轨迹时报错', () => {
    expect(() => combine({ label: '测试', recovery: 500 }, [
      { motion: ATOMIC_MOTIONS.close_eyes },
      { motion: ATOMIC_MOTIONS.widen_eyes },
    ])).toThrow('ParamEyeLOpen')
  })

  it('播放组合动作会打断用到相同主要参数的动作', () => {
    const player = createAtomicMotionPlayer()
    player.play('smile')
    player.update(0, reader)
    player.play('happy_nod')
    expect(player.isPlaying('smile')).toBe(false)
    expect(player.isPlaying('happy_nod')).toBe(true)
  })
})

describe('原子动作播放器', () => {
  it('没有播放时不输出变化', () => {
    const player = createAtomicMotionPlayer()
    expect(player.update(0)).toEqual({ set: {}, add: {} })
  })

  it('播放未知的动作返回 false', () => {
    const player = createAtomicMotionPlayer()
    expect(player.play('unknown' as never)).toBe(false)
    expect(player.isPlaying()).toBe(false)
  })

  it('点头：从第一帧开始计时，先低头再抬起，结束后回到 0', () => {
    const player = createAtomicMotionPlayer()
    player.play('nod')

    // 开始时间取第一次 update 的时间，与调用 play 时无关
    const values = sample(player, 5000, 5000 + nod.duration + nod.recovery + 20).map((v) => v.ParamAngleY ?? 0)
    expect(values[0]).toBeCloseTo(0, 6)
    expect(Math.min(...values)).toBeCloseTo(-15, 0)
    expect(values.every((v) => v <= 1e-9)).toBe(true)

    expect(player.isPlaying()).toBe(false)
    expect(player.update(99999)).toEqual({ set: {}, add: {} })
  })

  it('强度按比例缩放偏移量，播放时间按比例拉伸', () => {
    const player = createAtomicMotionPlayer()
    // 默认参数下点头最低处的时刻
    const peakAt = nod.duration * 0.35

    player.play('nod')
    player.update(0)
    const normal = player.update(peakAt).add.ParamAngleY!

    player.play('nod', { intensity: 0.5, duration: nod.duration * 2 })
    player.update(10000)
    const scaled = player.update(10000 + peakAt * 2).add.ParamAngleY!

    expect(scaled).toBeCloseTo(normal * 0.5, 6)
  })

  it('播放中途停止时，从当前姿态平滑恢复到空闲状态', () => {
    const player = createAtomicMotionPlayer()
    player.play('nod')
    player.update(0)
    const before = player.update(150).add.ParamAngleY!
    expect(before).toBeLessThan(-5)

    player.stop()
    expect(player.isPlaying()).toBe(false)

    // 停止后的第一帧保持原来的姿态，不会跳变
    expect(player.update(160).add.ParamAngleY).toBeCloseTo(before, 6)

    const values = sample(player, 170, 160 + nod.recovery - 10).map((v) => v.ParamAngleY ?? 0)
    for (let i = 1; i < values.length; i++) {
      // 单调回到 0
      expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!)
    }
    expect(player.update(160 + nod.recovery)).toEqual({ set: {}, add: {} })
  })

  it('播放中途再次播放：旧动作逐渐恢复，与新动作叠加，衔接处不跳变', () => {
    const player = createAtomicMotionPlayer()
    player.play('nod')
    player.update(0)
    const before = player.update(150).add.ParamAngleY!

    player.play('nod')
    expect(player.isPlaying()).toBe(true)
    // 新动作第一帧为 0，旧动作的恢复层还在原来的姿态
    expect(player.update(160).add.ParamAngleY).toBeCloseTo(before, 6)
  })

  it('reset 立即清空，不做恢复', () => {
    const player = createAtomicMotionPlayer()
    player.play('nod')
    player.update(0)
    player.update(150)
    player.stop()
    player.reset()
    expect(player.update(160)).toEqual({ set: {}, add: {} })
  })

  it('主要参数不同的动作同时播放，主要参数相同的动作互相打断', () => {
    const player = createAtomicMotionPlayer()
    player.play('nod')
    player.play('smile')
    expect(player.isPlaying('nod')).toBe(true)
    expect(player.isPlaying('smile')).toBe(true)

    player.update(0)
    const frame = player.update(200)
    expect(frame.add.ParamAngleY).toBeLessThan(0)
    expect(frame.add.ParamMouthForm).toBeGreaterThan(0)

    // 低头的主要参数也是 ParamAngleY，打断点头；微笑不受影响
    player.play('head_lower')
    expect(player.isPlaying('nod')).toBe(false)
    expect(player.isPlaying('smile')).toBe(true)

    player.stop('smile')
    expect(player.isPlaying('smile')).toBe(false)
    expect(player.isPlaying('head_lower')).toBe(true)
  })

  it('辅助参数只叠加，不打断别的动作', () => {
    // 单眼眨眼的辅助参数里有嘴角上扬（ParamMouthForm），但不会打断微笑，两者相加
    const smileOnly = createAtomicMotionPlayer()
    smileOnly.play('smile')
    const player = createAtomicMotionPlayer()
    player.play('smile')
    player.play('wink', { direction: 'left' })
    expect(player.isPlaying('smile')).toBe(true)

    smileOnly.update(0)
    player.update(0)
    const at = ATOMIC_MOTIONS.wink.duration * 0.5
    const alone = smileOnly.update(at).add.ParamMouthForm!
    const together = player.update(at).add.ParamMouthForm!
    expect(alone).toBeGreaterThan(0)
    expect(together).toBeGreaterThan(alone + 0.1)

    // 摇头的辅助参数里有 ParamAngleY，点头照常继续
    player.play('nod')
    player.play('shake_head')
    expect(player.isPlaying('nod')).toBe(true)
  })

  it('摆姿势的动作：做完后保持姿态，保持结束再恢复', () => {
    const lower = ATOMIC_MOTIONS.head_lower
    const player = createAtomicMotionPlayer()
    player.play('head_lower')
    player.update(0)

    const pose = player.update(lower.duration).add.ParamAngleY!
    expect(pose).toBeCloseTo(-18, 6)
    expect(player.update(lower.duration + lower.hold! - 10).add.ParamAngleY).toBeCloseTo(pose, 6)
    expect(player.isPlaying()).toBe(true)

    // 保持结束的这一帧仍是最后的姿态，从下一帧开始恢复
    expect(player.update(lower.duration + lower.hold!).add.ParamAngleY).toBeCloseTo(pose, 6)
    expect(player.isPlaying()).toBe(false)
    expect(player.update(lower.duration + lower.hold! + 10).add.ParamAngleY).toBeCloseTo(pose, 6)
    expect(player.update(lower.duration + lower.hold! + 10 + lower.recovery)).toEqual({ set: {}, add: {} })
  })

  it('活跃程度：播放（含保持）时为 1，恢复中逐渐降低，恢复完为 0', () => {
    const player = createAtomicMotionPlayer()
    player.update(0, reader)
    expect(player.activity()).toBe(0)

    player.play('close_eyes')
    const { duration, hold = 0, recovery } = ATOMIC_MOTIONS.close_eyes
    player.update(1000, reader)
    expect(player.activity()).toBe(1)
    player.update(1000 + duration + hold - 1, reader)
    expect(player.activity()).toBe(1)
    // 播放完的那一帧仍是最后的姿态，下一帧开始恢复
    player.update(1000 + duration + hold, reader)
    player.update(1000 + duration + hold + 1, reader)
    const levels = [0.25, 0.5, 0.75].map((t) => {
      player.update(1000 + duration + hold + 1 + recovery * t, reader)
      return player.activity()
    })
    expect(levels[0]).toBeLessThan(1)
    expect(levels[1]).toBeLessThan(levels[0]!)
    expect(levels[2]).toBeLessThan(levels[1]!)
    player.update(1000 + duration + hold + 1 + recovery, reader)
    expect(player.activity()).toBe(0)

    // 停止后同样从 1 开始降低；reset 直接归零
    player.play('close_eyes', { hold: Infinity })
    player.update(5000, reader)
    player.stop()
    player.update(5010, reader)
    expect(player.activity()).toBeCloseTo(1, 6)
    player.reset()
    expect(player.activity()).toBe(0)
  })

  it('保持时间为 Infinity 时一直保持，直到 stop', () => {
    const player = createAtomicMotionPlayer()
    player.play('head_tilt', { hold: Infinity, direction: 'left' })
    player.update(0)
    const pose = player.update(100000).add.ParamAngleZ!
    expect(pose).toBeCloseTo(15, 6)
    expect(player.isPlaying()).toBe(true)

    player.stop()
    expect(player.update(100010).add.ParamAngleZ).toBeCloseTo(pose, 6)
  })

  it('direction 决定转头的方向（屏幕右侧为 ParamAngleX 正方向）', () => {
    const turn = ATOMIC_MOTIONS.head_turn
    const player = createAtomicMotionPlayer()

    player.play('head_turn', { direction: 'right' })
    player.update(0)
    expect(player.update(turn.duration).add.ParamAngleX).toBeCloseTo(25, 6)

    player.reset()
    player.play('head_turn', { direction: 'left' })
    player.update(0)
    expect(player.update(turn.duration).add.ParamAngleX).toBeCloseTo(-25, 6)
  })

  it('单侧动作按屏幕方向选参数：L 是角色自己的左侧，在屏幕右侧', () => {
    const player = createAtomicMotionPlayer()
    player.play('wink', { direction: 'left' })
    player.update(0)
    const left = apply(player.update(ATOMIC_MOTIONS.wink.duration * 0.5, reader))
    expect(left.ParamEyeROpen).toBeCloseTo(0, 6)
    expect(left.ParamEyeLOpen).toBeCloseTo(BASE.ParamEyeLOpen!, 6)

    player.reset()
    player.play('eye_asymmetry', { direction: 'right' })
    player.update(0)
    const right = player.update(ATOMIC_MOTIONS.eye_asymmetry.duration).add
    expect(right.ParamEyeLOpen).toBeCloseTo(-0.5, 6)
    expect(right.ParamEyeROpen).toBeCloseTo(0, 6)
  })

  it('覆盖轨迹：闭眼时不论原来睁开多少都闭上，恢复后回到原来的值', () => {
    const close = ATOMIC_MOTIONS.close_eyes
    const player = createAtomicMotionPlayer()
    player.play('close_eyes')
    const frames = sample(player, 0, close.duration + close.hold! + close.recovery + 20)
    expect(Math.min(...frames.map((v) => v.ParamEyeLOpen!))).toBeCloseTo(0, 6)
    expect(frames[frames.length - 1]!.ParamEyeLOpen).toBe(BASE.ParamEyeLOpen)
  })

  it('睁大眼睛时睁到模型允许的最大值', () => {
    const player = createAtomicMotionPlayer()
    player.play('widen_eyes')
    player.update(0, reader)
    const values = apply(player.update(ATOMIC_MOTIONS.widen_eyes.duration, reader))
    expect(values.ParamEyeLOpen).toBeCloseTo(2, 6)
  })

  it('注视指定位置', () => {
    const player = createAtomicMotionPlayer()
    player.play('look_at', { target: { x: 0.4, y: -0.2 } })
    player.update(0, reader)
    const values = apply(player.update(ATOMIC_MOTIONS.look_at.duration, reader))
    expect(values.ParamEyeBallX).toBeCloseTo(0.4, 6)
    expect(values.ParamEyeBallY).toBeCloseTo(-0.2, 6)
  })

  describe.each(allNames)('%s', (name) => {
    const definition = ATOMIC_MOTIONS[name]
    const total = definition.duration + (definition.hold ?? 0) + definition.recovery

    it('从空闲状态开始，全程平滑，最后回到空闲状态', () => {
      const player = createAtomicMotionPlayer()
      expect(player.play(name, { direction: 'right', target: { x: 0.5, y: 0.5 } })).toBe(true)

      // 采样要够密：颤抖的频率约十赫兹，采样稀了相邻两帧本来就差得多
      const frames = sample(player, 0, total + 10, 2)
      const primary = Object.keys(definition.tracks)
      const ids = [...primary, ...Object.keys(definition.accents ?? {})]

      // 至少有一个主要参数动了
      const deviation = (id: string) => Math.max(...frames.map((v) => Math.abs((v[id] ?? 0) - (BASE[id] ?? 0))))
      expect(Math.max(...primary.map(deviation))).toBeGreaterThan(0.05)

      // 主要参数与辅助参数都要从空闲状态开始、全程平滑
      for (const id of ids) {
        expect(frames[0]![id] ?? 0).toBeCloseTo(BASE[id] ?? 0, 6)
        // 相邻两帧（2 毫秒）之间的变化不超过变化幅度的 1/5，即没有跳变
        const limit = deviation(id) / 5
        for (let i = 1; i < frames.length; i++) {
          const delta = Math.abs((frames[i]![id] ?? 0) - (frames[i - 1]![id] ?? 0))
          expect(delta).toBeLessThanOrEqual(limit + 1e-9)
        }
      }

      expect(player.update(total + 20, reader)).toEqual({ set: {}, add: {} })
      expect(player.isPlaying()).toBe(false)
    })
  })
})
