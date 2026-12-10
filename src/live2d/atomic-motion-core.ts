/**
 * 原子动作的类型与轨迹工具（动作定义见 atomic-motion-library.ts，播放器见 atomic-motions.ts）
 *
 * 一个原子动作由主要参数（tracks）与辅助参数（accents）的轨迹组成。
 * 辅助参数只做陪衬（如点头时身体跟着前倾），一律叠加，也不参与动作之间的打断。
 * 主要参数的每条轨迹是下面两种之一：
 * - 叠加（直接写成函数）：在参数原有的值上加偏移量。适合中立值为 0 的参数，
 *   如头部 / 身体角度、眉毛、嘴型，能与待机动作、表情自然叠加
 * - 覆盖（{ set, weight }）：按权重把参数拉向目标值。适合中立值不为 0、或另有模块在控制的参数，
 *   如眼睛开合（自动眨眼）、眼球（视线跟随）、嘴巴开合（口型同步）
 *
 * 参数方向（观看者视角）：
 * - ParamAngleX / ParamEyeBallX / ParamBodyAngleX 为正：朝屏幕右侧（与视线跟随一致）
 * - ParamAngleY / ParamEyeBallY 为正：抬头 / 向上看；ParamBodyAngleY 为正：身体后仰
 * - ParamAngleZ / ParamBodyAngleZ 为正：逆时针倾斜，即头顶倒向屏幕左侧
 * - 左右成对的参数（ParamEyeLOpen / ParamEyeROpen 等）：L 为角色自己的左侧，在屏幕右侧，
 *   所以 direction 为 left 时用 R，为 right 时用 L（见 PARAM_L_SIDE）
 */
import { easeFastSlow, easeInOutSine, lerp } from '@/utils/math'

/** 方向（观看者视角）：歪头、转头往哪边，摇头、张望先往哪边，单眼 / 单侧眉毛用哪一侧 */
export type AtomicMotionDirection = 'left' | 'right'

export interface AtomicMotionOptions {
  /** 强度：叠加轨迹的偏移量乘以这个倍数；覆盖轨迹的权重乘以这个倍数（最多到 1）。默认 1 */
  intensity?: number
  /** 动作本身的时间（毫秒），不含保持与恢复，默认用动作自身的时长 */
  duration?: number
  /** 动作做完后停在最后姿态的时间（毫秒），默认用动作自身的设置；Infinity 表示一直保持，直到 stop 或被别的动作打断 */
  hold?: number
  /** 方向，不指定时随机。不分方向的动作忽略它 */
  direction?: AtomicMotionDirection
  /** 注视的目标（眼球参数的取值，约 -1~1，x 向右、y 向上为正），用于 look_at */
  target?: { x: number, y: number }
}

export interface TrackContext {
  /** 方向：1 为屏幕右侧，-1 为屏幕左侧 */
  side: 1 | -1
  /** 从动作开始经过的时间（毫秒）。颤抖这类频率固定、不随时长伸缩的动作用它 */
  elapsed: number
  /** 播放时生成的一组随机数（0~1），同一次播放中不变，供视线游移等动作使用 */
  random: readonly number[]
  /** 播放时传入的注视目标 */
  target?: { x: number, y: number }
  /** 参数的最大值；模型没有这个参数或无法读取时返回 fallback */
  max: (id: string, fallback: number) => number
}

/** 播放进度（0~1）→ 值 */
export type Curve = (progress: number, context: TrackContext) => number

/** 覆盖轨迹：参数 = lerp(原有的值, set, weight) */
export interface SetTrack {
  set: Curve
  /** 0~1，0 时不影响参数，1 时完全等于目标值 */
  weight: Curve
}

/** 叠加轨迹（函数，返回强度为 1 时的偏移量）或覆盖轨迹 */
export type Track = Curve | SetTrack

export type AtomicMotionCategory = 'head' | 'eyes' | 'gaze' | 'mouth' | 'body' | 'compound'

export const ATOMIC_MOTION_CATEGORIES: { id: AtomicMotionCategory, label: string }[] = [
  { id: 'head', label: '头部' },
  { id: 'eyes', label: '眼睛' },
  { id: 'gaze', label: '视线' },
  { id: 'mouth', label: '嘴巴' },
  { id: 'body', label: '身体' },
  { id: 'compound', label: '综合' },
]

export interface AtomicMotionDefinition {
  label: string
  category: AtomicMotionCategory
  /** 默认的动作时间（毫秒） */
  duration: number
  /** 默认的保持时间（毫秒），不设为 0 */
  hold?: number
  /** 开始时从 0 渐入的时间（毫秒）。轨迹本身从 0 开始的动作不需要 */
  fadeIn?: number
  /** 结束或被打断后，插值恢复到空闲状态的时间（毫秒） */
  recovery: number
  /** 主要参数：参数 id → 轨迹。新动作会打断用到相同主要参数的动作 */
  tracks: Record<string, Track>
  /**
   * 辅助参数：参数 id → 叠加的偏移量（如点头时身体跟着前倾、眨单眼时嘴角上扬）。
   * 只叠加、不参与打断，所以不会因为一点陪衬的动作打断别的动作
   */
  accents?: Record<string, Curve>
}

// ===== 轨迹工具 =====

/**
 * 一次「下去再回来」：u 为 0~1 的进度，返回 0 → 1 → 0，在 peak 处到达 1。
 * peak 小于 0.5 时去得快、回得慢；两端的变化率都是 0，前后衔接不会顿挫
 */
export function dip(u: number, peak = 0.5): number {
  if (u <= 0 || u >= 1) return 0
  // 把时间扭曲成在 peak 处恰好过半，再套一个两端平缓的正弦波形
  const warped = u ** (Math.log(0.5) / Math.log(peak))
  return Math.sin(Math.PI * warped) ** 2
}

/** 关键帧：[进度, 值, 从上一帧到这一帧的缓动（不指定时见 keyframes）] */
export type Keyframe = [progress: number, value: number, ease?: (t: number) => number]

/**
 * 默认的缓动：快起慢收。离开静止位置的一段（幅度变大，或从一侧摆到另一侧）快起慢停，动作一开始就很明显；
 * 回到静止位置的一段（幅度变小）缓入缓出，慢慢收回。两种缓动在关键帧处速度都为 0，停顿自然
 */
function defaultEase(from: number, to: number): (t: number) => number {
  return Math.abs(to) < Math.abs(from) ? easeInOutSine : easeFastSlow
}

/** 关键帧插值：返回进度 → 值的函数。相邻关键帧之间按缓动插值（不指定缓动时快起慢收，见 defaultEase） */
export function keyframes(frames: Keyframe[]): (progress: number) => number {
  return (progress) => {
    const first = frames[0]!
    if (progress <= first[0]) return first[1]
    for (let i = 1; i < frames.length; i++) {
      const [t1, v1, ease] = frames[i]!
      const [t0, v0] = frames[i - 1]!
      if (progress <= t1) return lerp(v0, v1, (ease ?? defaultEase(v0, v1))((progress - t0) / (t1 - t0)))
    }
    return frames[frames.length - 1]![1]
  }
}

/** 摆到一个姿势：0 → 1，快起慢停（之后由保持、恢复两段接手） */
export const toPose = keyframes([[0, 0], [1, 1]])

/** 渐入、保持、渐出，给往复动作或覆盖轨迹的权重做包络 */
export function envelope(fadeIn: number, fadeOut = fadeIn) {
  return keyframes([[0, 0], [fadeIn, 1], [1 - fadeOut, 1], [1, 0]])
}

/** 叠加轨迹：摆到 value 后保持 */
export function pose(value: number): Curve {
  return (p) => value * toPose(p)
}

/** 覆盖轨迹：把参数拉到目标值（默认在动作期间渐入，之后保持） */
export function setTo(value: number | Curve, weight: Curve = toPose): SetTrack {
  return { set: typeof value === 'number' ? () => value : value, weight }
}

/**
 * 名字带 L / R 的参数在屏幕上的哪一侧：L 是角色自己的左侧，即屏幕右侧（side 为 1）。
 * 单眼眨眼、单侧挑眉等单侧动作都按这里选参数，个别模型约定相反时改这两个值即可
 */
export const PARAM_L_SIDE = 1 as const
export const PARAM_R_SIDE = -1 as const

/** 只在 side 为 which 的一侧生效，另一侧为 0（用于单眼、单侧眉毛） */
export function onSide(which: 1 | -1, curve: Curve): Curve {
  return (p, context) => (context.side === which ? curve(p, context) : 0)
}

// ===== 组合动作 =====

/** 组合动作中的一个原子动作 */
export interface CompoundPart {
  motion: AtomicMotionDefinition
  /** 比组合动作开始晚多少毫秒开始，默认 0 */
  delay?: number
  /** 这个动作的强度（同 AtomicMotionOptions.intensity），默认 1 */
  intensity?: number
  /** 方向是否与组合动作相反（如头往一侧转、身体往另一侧转），默认相同 */
  mirror?: boolean
}

export interface CompoundOptions {
  label: string
  /** 组合动作的保持时间（毫秒），各原子动作自己的保持时间不再生效 */
  hold?: number
  recovery: number
  /** 组合动作的时长（毫秒），默认为最后一个原子动作做完的时间 */
  duration?: number
}

const isSetTrack = (track: Track): track is SetTrack => typeof track !== 'function'

/**
 * 把几个原子动作按各自的开始时间、强度、方向合成一个动作（分类为 compound），用法与普通动作完全相同：
 * - 每个原子动作按自己的时长做完后停在最后的姿态，直到组合动作的保持结束，再一起恢复；
 * - 同一个参数的叠加轨迹与辅助参数相加；只要在某个原子动作中是主要参数，在组合动作中也是主要参数（参与打断）；
 * - 同一个参数不能有两条覆盖轨迹（两个目标值无法同时满足），定义时直接报错
 */
export function combine(options: CompoundOptions, parts: CompoundPart[]): AtomicMotionDefinition {
  const duration = options.duration
    ?? Math.max(...parts.map(({ motion, delay = 0 }) => delay + motion.duration))

  // 把组合动作的进度与上下文换算成某个原子动作自己的进度与上下文
  const local = (part: CompoundPart) => {
    const { motion, delay = 0, intensity = 1, mirror = false } = part
    const scale = (curve: Curve): Curve => (p, context) => {
      const time = p * duration - delay
      if (time <= 0) return 0
      const progress = Math.min(time / motion.duration, 1)
      const fadeIn = motion.fadeIn ? easeInOutSine(Math.min(time / motion.fadeIn, 1)) : 1
      const side = mirror ? (-context.side as 1 | -1) : context.side
      return curve(progress, { ...context, side, elapsed: progress * motion.duration }) * intensity * fadeIn
    }
    // 覆盖轨迹的目标值不随强度缩放，只缩放权重
    const target = (curve: Curve): Curve => (p, context) => {
      const progress = Math.min(Math.max(p * duration - delay, 0) / motion.duration, 1)
      const side = mirror ? (-context.side as 1 | -1) : context.side
      return curve(progress, { ...context, side, elapsed: progress * motion.duration })
    }
    return { scale, target }
  }

  const sets: Record<string, SetTrack> = {}
  const primary = new Set<string>()
  const offsets: Record<string, Curve[]> = {}
  const addOffset = (id: string, curve: Curve) => (offsets[id] ??= []).push(curve)

  for (const part of parts) {
    const { scale, target } = local(part)
    for (const [id, track] of Object.entries(part.motion.tracks)) {
      if (isSetTrack(track)) {
        if (sets[id]) throw new Error(`组合动作「${options.label}」中 ${id} 有两条覆盖轨迹`)
        sets[id] = { set: target(track.set), weight: scale(track.weight) }
      }
      else {
        primary.add(id)
        addOffset(id, scale(track))
      }
    }
    for (const [id, accent] of Object.entries(part.motion.accents ?? {})) addOffset(id, scale(accent))
  }

  const sum = (curves: Curve[]): Curve => (p, context) => curves.reduce((total, curve) => total + curve(p, context), 0)
  const tracks: Record<string, Track> = { ...sets }
  const accents: Record<string, Curve> = {}
  for (const [id, curves] of Object.entries(offsets)) {
    // 覆盖轨迹所在的参数上的叠加量放进辅助参数（先覆盖再叠加）
    if (primary.has(id) && !sets[id]) tracks[id] = sum(curves)
    else accents[id] = sum(curves)
  }

  return {
    label: options.label,
    category: 'compound',
    duration,
    hold: options.hold ?? 0,
    recovery: options.recovery,
    tracks,
    accents,
  }
}
