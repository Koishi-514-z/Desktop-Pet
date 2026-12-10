/**
 * 原子动作库：所有可播放的原子动作的定义（类型与轨迹工具见 atomic-motion-core.ts）
 *
 * 新增动作：在下面对应的分类中加一条即可，名称（键）会自动加入 AtomicMotionName。
 * 叠加轨迹直接写成函数，覆盖轨迹用 setTo / { set, weight }，两者的区别见 atomic-motion-core.ts
 *
 * 节奏上快起慢收，动作才显眼：摆到姿势、离开静止位置时快（toPose 与 keyframes 默认如此），
 * 回到静止位置时慢——摆姿势的动作，恢复时间（recovery）取摆到姿势所用时间（duration）的约 1.5～2 倍
 */
import {
  type AtomicMotionDefinition,
  combine,
  type Curve,
  dip,
  envelope,
  keyframes,
  onSide,
  PARAM_L_SIDE,
  PARAM_R_SIDE,
  pose,
  setTo,
  toPose,
} from './atomic-motion-core'
import { clamp, easeInOutSine, easeInQuad, easeOutCubic } from '@/utils/math'

// ===== 头部 =====

// 点一下头：低头快、抬头慢（快起慢收）
const nodOnce = (p: number) => dip(p, 0.28)
// 连续点两下，第二下幅度小一些
const nodTwice = (p: number) => (p < 0.5 ? dip(p * 2, 0.28) : 0.75 * dip(p * 2 - 1, 0.28))

// 摇头：左右两个来回，很快到达最大幅度，之后逐渐减弱
const shakeEnvelope = keyframes([[0, 0], [0.15, 1], [0.6, 0.8], [1, 0]])
const shakeCurve = (p: number) => Math.sin(4 * Math.PI * p) * shakeEnvelope(p)

// 渐入、保持、渐出，给摇晃、颤抖这类往复动作做包络
const swayEnvelope = envelope(0.2)
const swayCurve = (p: number) => Math.sin(2 * Math.PI * p) * swayEnvelope(p)
const shiverEnvelope = keyframes([[0, 0], [0.1, 1], [0.7, 1], [1, 0]])

// 张望：先看一侧、停一下，再看另一侧、停一下，最后回到正前方
const scanCurve = keyframes([[0, 0], [0.2, 1], [0.4, 1], [0.65, -1], [0.85, -1], [1, 0]])

// 转头时眼睛先到位，头随后跟上
const eyesLead = keyframes([[0, 0], [0.5, 1], [1, 1]])

// 突然后仰：很快仰到最大，再稍微回落一点停住
const recoilCurve = keyframes([[0, 0], [0.3, 1, easeOutCubic], [1, 0.85]])
// 突然垂下：越落越快，触底后轻微回弹
const dropCurve = keyframes([[0, 0], [0.55, 1.08, easeInQuad], [0.8, 0.95], [1, 1]])

const head = {
  nod: {
    label: '点头',
    category: 'head',
    duration: 600,
    recovery: 200,
    tracks: {
      ParamAngleY: (p) => -15 * nodOnce(p),
    },
    accents: {
      // 身体略微前倾，跟着头动
      ParamBodyAngleY: (p) => -3 * nodOnce(p),
      // 低头时眼球略微上抬，视线仍落在原处
      ParamEyeBallY: (p) => 0.15 * nodOnce(p),
    },
  },
  double_nod: {
    label: '连续点头',
    category: 'head',
    duration: 1000,
    recovery: 200,
    tracks: {
      ParamAngleY: (p) => -15 * nodTwice(p),
    },
    accents: {
      ParamBodyAngleY: (p) => -3 * nodTwice(p),
      ParamEyeBallY: (p) => 0.15 * nodTwice(p),
    },
  },
  shake_head: {
    label: '摇头否定',
    category: 'head',
    duration: 800,
    recovery: 200,
    tracks: {
      ParamAngleX: (p, { side }) => side * 15 * shakeCurve(p),
    },
    accents: {
      // 摇头时头微微低下
      ParamAngleY: (p) => -3 * shakeEnvelope(p),
      ParamBodyAngleX: (p, { side }) => side * 2 * shakeCurve(p),
    },
  },
  head_tilt: {
    label: '歪头',
    category: 'head',
    duration: 500,
    hold: 1200,
    recovery: 800,
    tracks: {
      // 向右歪 = 头顶倒向屏幕右侧 = 顺时针 = ParamAngleZ 为负
      ParamAngleZ: (p, { side }) => -side * 15 * toPose(p),
    },
    accents: {
      // 脸也稍微转向同一侧
      ParamAngleX: (p, { side }) => side * 4 * toPose(p),
      ParamBodyAngleZ: (p, { side }) => -side * 3 * toPose(p),
    },
  },
  head_lower: {
    label: '低头',
    category: 'head',
    duration: 600,
    hold: 1000,
    recovery: 900,
    tracks: {
      ParamAngleY: pose(-18),
    },
    accents: {
      ParamBodyAngleY: pose(-3),
      // 视线也垂下
      ParamEyeBallY: pose(-0.3),
    },
  },
  head_raise: {
    label: '抬头',
    category: 'head',
    duration: 500,
    hold: 1000,
    recovery: 800,
    tracks: {
      ParamAngleY: pose(18),
    },
    accents: {
      ParamBodyAngleY: pose(2),
      ParamEyeBallY: pose(0.3),
    },
  },
  head_turn: {
    label: '转头',
    category: 'head',
    duration: 500,
    hold: 1000,
    recovery: 800,
    tracks: {
      ParamAngleX: (p, { side }) => side * 25 * toPose(p),
    },
    accents: {
      ParamEyeBallX: (p, { side }) => side * 0.5 * eyesLead(p),
      ParamBodyAngleX: (p, { side }) => side * 6 * toPose(p),
    },
  },
  head_recoil: {
    label: '头部突然后仰',
    category: 'head',
    duration: 350,
    hold: 150,
    recovery: 800,
    tracks: {
      ParamAngleY: (p) => 18 * recoilCurve(p),
    },
    accents: {
      ParamBodyAngleY: (p) => 5 * recoilCurve(p),
    },
  },
  head_scan: {
    label: '左右张望',
    category: 'head',
    duration: 2000,
    recovery: 300,
    tracks: {
      ParamAngleX: (p, { side }) => side * 20 * scanCurve(p),
    },
    accents: {
      // 眼睛跟着看过去
      ParamEyeBallX: (p, { side }) => side * 0.6 * scanCurve(p),
      ParamBodyAngleX: (p, { side }) => side * 3 * scanCurve(p),
    },
  },
  head_sway: {
    label: '轻轻摇晃头部',
    category: 'head',
    duration: 2000,
    recovery: 300,
    tracks: {
      // 先向 side 一侧倾斜，再倒向另一侧，脸跟着轻微转动
      ParamAngleZ: (p, { side }) => -side * 10 * swayCurve(p),
      ParamAngleX: (p, { side }) => side * 5 * swayCurve(p),
    },
    accents: {
      ParamBodyAngleZ: (p, { side }) => -side * 3 * swayCurve(p),
    },
  },
  head_drop: {
    label: '头部突然垂下',
    category: 'head',
    duration: 400,
    hold: 1000,
    recovery: 1000,
    tracks: {
      ParamAngleY: (p) => -22 * dropCurve(p),
    },
    accents: {
      ParamBodyAngleY: (p) => -4 * dropCurve(p),
      ParamEyeBallY: (p) => -0.3 * dropCurve(p),
    },
  },
  head_shiver: {
    label: '头部轻微颤抖',
    category: 'head',
    duration: 800,
    recovery: 150,
    tracks: {
      // 频率固定（与时长无关），几个不成倍数的频率叠加，避免看起来像机械振动
      ParamAngleX: (p, { elapsed }) => {
        const s = elapsed / 1000
        return 2 * (Math.sin(2 * Math.PI * 11 * s) + 0.4 * Math.sin(2 * Math.PI * 17 * s + 1)) * shiverEnvelope(p)
      },
      ParamAngleZ: (p, { elapsed }) => 0.3 * Math.sin(2 * Math.PI * 13 * elapsed / 1000 + 2) * shiverEnvelope(p),
    },
  },
} satisfies Record<string, AtomicMotionDefinition>

// ===== 眼睛 =====
// 完全闭眼、睁眼、睁大用覆盖轨迹（期间不再自动眨眼）；半闭、眯眼、不对称用叠加轨迹，期间照常眨眼

// 眨眼：闭得快、睁得慢
const blinkCurve = (p: number) => dip(p, 0.4)
// 缓慢眨眼、单眼眨眼：闭上后停一下
const slowBlinkCurve = keyframes([[0, 0], [0.4, 1], [0.6, 1], [1, 0]])
const winkCurve = keyframes([[0, 0], [0.25, 1], [0.65, 1], [1, 0]])

const closeEye = (weight: Curve) => ({ set: () => 0, weight })

const eyes = {
  blink: {
    label: '自然眨眼',
    category: 'eyes',
    duration: 200,
    recovery: 100,
    tracks: {
      ParamEyeLOpen: closeEye(blinkCurve),
      ParamEyeROpen: closeEye(blinkCurve),
    },
  },
  slow_blink: {
    label: '缓慢眨眼',
    category: 'eyes',
    duration: 700,
    recovery: 100,
    tracks: {
      ParamEyeLOpen: closeEye(slowBlinkCurve),
      ParamEyeROpen: closeEye(slowBlinkCurve),
    },
    accents: {
      // 闭眼时头跟着微微低下，像放松时的一次慢眨眼
      ParamAngleY: (p) => -3 * slowBlinkCurve(p),
    },
  },
  wink: {
    label: '单眼眨眼',
    category: 'eyes',
    duration: 1000,
    recovery: 100,
    tracks: {
      ParamEyeLOpen: closeEye(onSide(PARAM_L_SIDE, winkCurve)),
      ParamEyeROpen: closeEye(onSide(PARAM_R_SIDE, winkCurve)),
    },
    accents: {
      // 头歪向眨眼的一侧，嘴角上扬，眨眼那侧的眉毛跟着压低
      ParamAngleZ: (p, { side }) => -side * 5 * winkCurve(p),
      ParamMouthForm: (p) => 0.4 * winkCurve(p),
      ParamBrowLY: onSide(PARAM_L_SIDE, (p) => -0.2 * winkCurve(p)),
      ParamBrowRY: onSide(PARAM_R_SIDE, (p) => -0.2 * winkCurve(p)),
    },
  },
  close_eyes: {
    label: '闭眼',
    category: 'eyes',
    duration: 300,
    hold: 2000,
    recovery: 500,
    tracks: {
      ParamEyeLOpen: setTo(0),
      ParamEyeROpen: setTo(0),
    },
  },
  open_eyes: {
    label: '睁眼',
    category: 'eyes',
    duration: 300,
    hold: 300,
    recovery: 300,
    tracks: {
      ParamEyeLOpen: setTo(1),
      ParamEyeROpen: setTo(1),
    },
  },
  half_close_eyes: {
    label: '半闭眼',
    category: 'eyes',
    duration: 400,
    hold: 1500,
    recovery: 600,
    tracks: {
      ParamEyeLOpen: pose(-0.5),
      ParamEyeROpen: pose(-0.5),
    },
  },
  squint: {
    label: '眯眼',
    category: 'eyes',
    duration: 400,
    hold: 1500,
    recovery: 600,
    tracks: {
      ParamEyeLOpen: pose(-0.8),
      ParamEyeROpen: pose(-0.8),
    },
    accents: {
      // 眯眼时眉毛一起压低
      ParamBrowLY: pose(-0.3),
      ParamBrowRY: pose(-0.3),
    },
  },
  widen_eyes: {
    label: '睁大眼睛',
    category: 'eyes',
    duration: 200,
    hold: 800,
    recovery: 500,
    tracks: {
      // 睁到模型允许的最大值（多数模型为 1，此时效果是盯着不眨眼）
      ParamEyeLOpen: setTo((_, { max }) => max('ParamEyeLOpen', 1)),
      ParamEyeROpen: setTo((_, { max }) => max('ParamEyeROpen', 1)),
    },
    accents: {
      // 吃惊：眉毛抬起，头微微后仰
      ParamBrowLY: pose(0.6),
      ParamBrowRY: pose(0.6),
      ParamAngleY: pose(3),
    },
  },
  eye_asymmetry: {
    label: '双眼不对称',
    category: 'eyes',
    duration: 400,
    hold: 1500,
    recovery: 600,
    tracks: {
      // direction 一侧的眼睛半闭，另一侧不变
      ParamEyeLOpen: onSide(PARAM_L_SIDE, pose(-0.5)),
      ParamEyeROpen: onSide(PARAM_R_SIDE, pose(-0.5)),
    },
    accents: {
      // 怀疑的神情：半闭那侧的眉毛压低，另一侧略微抬起
      ParamBrowLY: (p, { side }) => (side === PARAM_L_SIDE ? -0.25 : 0.15) * toPose(p),
      ParamBrowRY: (p, { side }) => (side === PARAM_R_SIDE ? -0.25 : 0.15) * toPose(p),
    },
  },
} satisfies Record<string, AtomicMotionDefinition>

// ===== 视线 =====
// 全部用覆盖轨迹：期间盖过视线跟随与待机动作中的眼球运动，结束后交还。
// 头也跟着稍微转过去（辅助参数）

const gazeEnvelope = envelope(0.1)
// 巡视：看向一侧、停留，再看向另一侧、停留，最后回到中间
const eyeScanCurve = keyframes([[0, 0], [0.2, 1], [0.35, 1], [0.65, -1], [0.8, -1], [1, 0]])
// 转眼球：从一侧经过上方转到另一侧
const rollAngle = (p: number) => Math.PI * easeInOutSine(p)
const rollEnvelope = envelope(0.15)

// 视线游移：依次看向三个随机的位置，每处停留一会儿
function wander(axis: 0 | 1): Curve {
  const range = axis === 0 ? 0.7 : 0.4
  return (p, { random }) => {
    const [a, b, c] = [0, 1, 2].map((i) => (random[i * 2 + axis]! * 2 - 1) * range) as [number, number, number]
    return keyframes([[0, a], [0.25, a], [0.4, b], [0.6, b], [0.75, c], [1, c]])(p)
  }
}
const wanderX = wander(0)
const wanderY = wander(1)

const gaze = {
  look_at: {
    label: '注视指定位置',
    category: 'gaze',
    duration: 250,
    hold: 1500,
    recovery: 500,
    tracks: {
      ParamEyeBallX: setTo((_, { target }) => target?.x ?? 0),
      ParamEyeBallY: setTo((_, { target }) => target?.y ?? 0),
    },
    accents: {
      ParamAngleX: (p, { target }) => (target?.x ?? 0) * 16 * toPose(p),
      ParamAngleY: (p, { target }) => (target?.y ?? 0) * 12 * toPose(p),
    },
  },
  look_left: {
    label: '向左看',
    category: 'gaze',
    duration: 250,
    hold: 1500,
    recovery: 500,
    tracks: { ParamEyeBallX: setTo(-0.8) },
    accents: { ParamAngleX: pose(-12) },
  },
  look_right: {
    label: '向右看',
    category: 'gaze',
    duration: 250,
    hold: 1500,
    recovery: 500,
    tracks: { ParamEyeBallX: setTo(0.8) },
    accents: { ParamAngleX: pose(12) },
  },
  look_up: {
    label: '向上看',
    category: 'gaze',
    duration: 250,
    hold: 1500,
    recovery: 500,
    tracks: { ParamEyeBallY: setTo(0.8) },
    accents: { ParamAngleY: pose(10) },
  },
  look_down: {
    label: '向下看',
    category: 'gaze',
    duration: 250,
    hold: 1500,
    recovery: 500,
    tracks: { ParamEyeBallY: setTo(-0.8) },
    accents: { ParamAngleY: pose(-10) },
  },
  look_away: {
    label: '移开视线',
    category: 'gaze',
    duration: 300,
    hold: 1500,
    recovery: 600,
    tracks: {
      ParamEyeBallX: setTo((_, { side }) => side * 0.8),
      ParamEyeBallY: setTo(-0.3),
    },
    accents: {
      // 头也稍微别过去、低下
      ParamAngleX: (p, { side }) => side * 12 * toPose(p),
      ParamAngleY: pose(-6),
    },
  },
  eye_scan: {
    label: '左右巡视',
    category: 'gaze',
    duration: 1500,
    recovery: 200,
    tracks: {
      ParamEyeBallX: setTo((p, { side }) => side * 0.8 * eyeScanCurve(p), gazeEnvelope),
    },
    accents: {
      ParamAngleX: (p, { side }) => side * 12 * eyeScanCurve(p),
    },
  },
  eye_roll: {
    label: '向上转动眼球',
    category: 'gaze',
    duration: 800,
    recovery: 200,
    tracks: {
      ParamEyeBallX: setTo((p, { side }) => -side * 0.8 * Math.cos(rollAngle(p)), rollEnvelope),
      ParamEyeBallY: setTo((p) => 0.8 * Math.sin(rollAngle(p)), rollEnvelope),
    },
    accents: {
      // 翻白眼时头跟着微微上扬
      ParamAngleY: (p) => 8 * Math.sin(rollAngle(p)) * rollEnvelope(p),
    },
  },
  gaze_wander: {
    label: '视线随机游移',
    category: 'gaze',
    duration: 3000,
    recovery: 300,
    tracks: {
      ParamEyeBallX: setTo(wanderX, gazeEnvelope),
      ParamEyeBallY: setTo(wanderY, gazeEnvelope),
    },
    accents: {
      ParamAngleX: (p, context) => 16 * wanderX(p, context) * gazeEnvelope(p),
      ParamAngleY: (p, context) => 16 * wanderY(p, context) * gazeEnvelope(p),
    },
  },
} satisfies Record<string, AtomicMotionDefinition>

// ===== 嘴巴 =====
// 嘴型叠加（与表情叠加）；嘴巴开合用覆盖轨迹，期间盖过口型同步

const mouth = {
  smile: {
    label: '微笑',
    category: 'mouth',
    duration: 400,
    hold: 2000,
    recovery: 800,
    tracks: { ParamMouthForm: pose(1) },
    accents: {
      // 嘴唇微微张开，笑容更明显
      ParamMouthOpenY: pose(0.15),
      // 笑起来脸颊上提，眼睛略微眯起（叠加，照常眨眼）
      ParamEyeLOpen: pose(-0.15),
      ParamEyeROpen: pose(-0.15),
      // 头微微歪向一侧、稍稍扬起
      ParamAngleZ: (p, { side }) => -side * 4 * toPose(p),
      ParamAngleY: pose(2),
    },
  },
  big_smile: {
    label: '灿烂地笑',
    category: 'mouth',
    duration: 400,
    hold: 2000,
    recovery: 800,
    tracks: { ParamMouthForm: pose(1) },
    accents: {
      // 嘴巴张开，笑出来
      ParamMouthOpenY: pose(0.5),
      // 脸颊上提，眼睛明显眯起（叠加，照常眨眼）
      ParamEyeLOpen: pose(-0.35),
      ParamEyeROpen: pose(-0.35),
      // 头扬起、歪向一侧，身体微微后仰
      ParamAngleY: pose(5),
      ParamAngleZ: (p, { side }) => -side * 6 * toPose(p),
      ParamBodyAngleY: pose(3),
    },
  },
  frown: {
    label: '嘴角下垂',
    category: 'mouth',
    duration: 400,
    hold: 2000,
    recovery: 800,
    tracks: { ParamMouthForm: pose(-1) },
    accents: {
      // 不高兴：眉毛压低
      ParamBrowLY: pose(-0.3),
      ParamBrowRY: pose(-0.3),
      // 眼皮耷拉，视线垂下并稍微瞥向一侧（叠加，照常眨眼）
      ParamEyeLOpen: pose(-0.2),
      ParamEyeROpen: pose(-0.2),
      ParamEyeBallY: pose(-0.3),
      ParamEyeBallX: (p, { side }) => side * 0.2 * toPose(p),
      // 头低下、微微别过去、歪向同一侧，身体也稍微塌下去
      ParamAngleY: pose(-6),
      ParamAngleX: (p, { side }) => side * 5 * toPose(p),
      ParamAngleZ: (p, { side }) => -side * 3 * toPose(p),
      ParamBodyAngleY: pose(-3),
    },
  },
  mouth_open: {
    label: '张嘴',
    category: 'mouth',
    duration: 250,
    hold: 1000,
    recovery: 300,
    tracks: { ParamMouthOpenY: setTo(1) },
  },
  mouth_close: {
    label: '闭嘴',
    category: 'mouth',
    duration: 200,
    hold: 1000,
    recovery: 300,
    tracks: { ParamMouthOpenY: setTo(0) },
  },
  mouth_part: {
    label: '微微张嘴',
    category: 'mouth',
    duration: 300,
    hold: 1500,
    recovery: 300,
    tracks: { ParamMouthOpenY: setTo(0.3) },
  },
} satisfies Record<string, AtomicMotionDefinition>

// ===== 身体 =====

const bodyTwistCurve = (p: number) => Math.sin(4 * Math.PI * p) * swayEnvelope(p)
// 身体颤抖：每秒 9 次的左右颤动（elapsed 为毫秒）
const bodyShiverWave = (elapsed: number) => Math.sin(2 * Math.PI * 9 * elapsed / 1000)

const body = {
  body_turn: {
    label: '身体左右转动',
    category: 'body',
    duration: 600,
    hold: 1200,
    recovery: 900,
    tracks: { ParamBodyAngleX: (p, { side }) => side * 8 * toPose(p) },
    // 头跟着转过去一点
    accents: { ParamAngleX: (p, { side }) => side * 3 * toPose(p) },
  },
  body_tilt: {
    label: '身体侧倾',
    category: 'body',
    duration: 600,
    hold: 1200,
    recovery: 900,
    tracks: { ParamBodyAngleZ: (p, { side }) => -side * 6 * toPose(p) },
    // 头向反方向稍微歪回来，保持平衡
    accents: { ParamAngleZ: (p, { side }) => side * 2 * toPose(p) },
  },
  body_raise: {
    label: '身体上移',
    category: 'body',
    duration: 400,
    hold: 1000,
    recovery: 800,
    tracks: { ParamBodyAngleY: pose(5) },
  },
  body_lower: {
    label: '身体下移',
    category: 'body',
    duration: 400,
    hold: 1000,
    recovery: 800,
    tracks: { ParamBodyAngleY: pose(-5) },
  },
  body_bounce: {
    label: '身体轻快弹动',
    category: 'body',
    duration: 500,
    recovery: 150,
    tracks: { ParamBodyAngleY: (p) => 8 * dip(p, 0.3) },
    // 头稍晚一点跟着上下点一下
    accents: { ParamAngleY: (p) => 3 * dip(clamp((p - 0.1) / 0.9, 0, 1), 0.3) },
  },
  body_sway: {
    label: '身体左右摇摆',
    category: 'body',
    duration: 2000,
    recovery: 300,
    tracks: { ParamBodyAngleZ: (p, { side }) => -side * 4 * swayCurve(p) },
    // 头跟着轻轻摆
    accents: { ParamAngleZ: (p, { side }) => -side * 3 * swayCurve(p) },
  },
  body_twist: {
    label: '身体来回扭动',
    category: 'body',
    duration: 1500,
    recovery: 300,
    tracks: { ParamBodyAngleX: (p, { side }) => side * 6 * bodyTwistCurve(p) },
  },
  body_shiver: {
    label: '身体颤抖',
    category: 'body',
    duration: 800,
    recovery: 150,
    // 快速左右颤动：频率固定（与时长无关），头跟着小幅晃动
    tracks: { ParamBodyAngleX: (p, { elapsed }) => 1.5 * bodyShiverWave(elapsed) * shiverEnvelope(p) },
    accents: { ParamAngleX: (p, { elapsed }) => 1.0 * bodyShiverWave(elapsed) * shiverEnvelope(p) },
  },
  body_slump: {
    label: '身体下沉',
    category: 'body',
    duration: 800,
    hold: 1500,
    recovery: 1100,
    tracks: { ParamBodyAngleY: pose(-6) },
    // 垂头丧气：头和视线都垂下
    accents: {
      ParamAngleY: pose(-6),
      ParamEyeBallY: pose(-0.2),
    },
  },
} satisfies Record<string, AtomicMotionDefinition>

// ===== 综合 =====
// 由视线、头部、嘴型等组合成的动作：思考单独定义，其余由原子动作组合（见 combine）

// 思考：很快进入姿势，之后头和眼睛缓慢地小幅游移，像在回想
const thinkInto = keyframes([[0, 0], [0.15, 1], [1, 1]])
// 眼睛在思考期间来回游移两次
const thinkEyeDrift = (p: number) => Math.sin(4 * Math.PI * p) * swayEnvelope(p)

const compound = {
  think: {
    label: '思考',
    category: 'compound',
    duration: 3000,
    // 慢慢回过神来
    recovery: 1200,
    tracks: {
      // 视线望向斜上方，期间小幅游移
      ParamEyeBallX: setTo((p, { side }) => side * (0.75 + 0.15 * thinkEyeDrift(p)), thinkInto),
      ParamEyeBallY: setTo((p) => 0.75 + 0.1 * thinkEyeDrift(p), thinkInto),
      // 头歪向望去的一侧，期间轻轻晃一个来回
      ParamAngleZ: (p, { side }) => -side * (14 * thinkInto(p) + 3 * swayCurve(p)),
    },
    accents: {
      // 头转向望去的一侧、扬起，嘴角略微抿平
      ParamAngleX: (p, { side }) => side * 14 * thinkInto(p),
      ParamAngleY: (p) => 10 * thinkInto(p),
      ParamMouthForm: (p) => -0.3 * thinkInto(p),
    },
  },

  // ----- 常用的组合动作：由上面的原子动作按先后、强度组合而成（见 combine） -----
  // 方向一律跟随组合动作：歪头、转头、移开视线、身体转向都朝同一侧

  happy_nod: combine({ label: '开心地点头', hold: 1200, recovery: 800 }, [
    { motion: mouth.big_smile, intensity: 0.8 },
    // 先笑起来，再连连点头
    { motion: head.double_nod, delay: 150 },
  ]),
  cheer: combine({ label: '雀跃', hold: 600, recovery: 800 }, [
    { motion: mouth.big_smile },
    // 连着弹两下
    { motion: body.body_bounce },
    { motion: body.body_bounce, delay: 450 },
  ]),
  shy: combine({ label: '害羞', hold: 1000, recovery: 900 }, [
    // 先移开视线，再低下头，身体扭捏一下，嘴角带一点笑
    { motion: gaze.look_away },
    { motion: head.head_lower, intensity: 0.6, delay: 150 },
    { motion: mouth.smile, intensity: 0.6 },
    { motion: body.body_twist, intensity: 0.6, delay: 200 },
  ]),
  surprised: combine({ label: '吃惊', hold: 800, recovery: 800 }, [
    { motion: head.head_recoil },
    { motion: eyes.widen_eyes },
    { motion: body.body_raise, intensity: 0.5 },
  ]),
  scared: combine({ label: '害怕', hold: 600, recovery: 800 }, [
    // 睁大眼睛、缩起身子，然后发抖
    { motion: eyes.widen_eyes },
    { motion: body.body_lower },
    { motion: head.head_lower, intensity: 0.4 },
    { motion: body.body_shiver, delay: 100 },
  ]),
  deflated: combine({ label: '泄气', hold: 1500, recovery: 1100 }, [
    // 头一下子垂下去，身体随后塌下去
    { motion: head.head_drop },
    { motion: eyes.half_close_eyes },
    { motion: body.body_slump, intensity: 0.7, delay: 150 },
    { motion: mouth.frown, intensity: 0.4 },
  ]),
  puzzled: combine({ label: '疑惑', hold: 1200, recovery: 800 }, [
    // 歪头，歪向的一侧眯起一只眼，嘴角略微下撇
    { motion: head.head_tilt },
    { motion: eyes.eye_asymmetry },
    { motion: mouth.frown, intensity: 0.3 },
  ]),
  curious: combine({ label: '好奇', hold: 1200, recovery: 900 }, [
    // 身子和头都歪过去，眼睛睁大一些
    { motion: head.head_tilt, intensity: 0.8 },
    { motion: body.body_tilt, intensity: 0.8 },
    { motion: eyes.widen_eyes, intensity: 0.5 },
  ]),
  smug: combine({ label: '得意', hold: 1200, recovery: 900 }, [
    // 扬起头、挺起身子，眼睛半眯着笑
    { motion: head.head_raise },
    { motion: eyes.half_close_eyes, intensity: 0.6 },
    { motion: mouth.smile, intensity: 0.8 },
    { motion: body.body_raise, intensity: 0.6 },
  ]),
  sulk: combine({ label: '闹别扭', hold: 1500, recovery: 900 }, [
    // 把头和视线都别过去，嘴角下垂，身子也跟着转开
    { motion: head.head_turn },
    { motion: gaze.look_away },
    { motion: mouth.frown, intensity: 0.7 },
    { motion: body.body_turn, intensity: 0.6, delay: 100 },
  ]),
  refuse: combine({ label: '拒绝', hold: 800, recovery: 800 }, [
    { motion: head.shake_head },
    { motion: mouth.frown, intensity: 0.6 },
    { motion: eyes.half_close_eyes, intensity: 0.4 },
  ]),
  listen: combine({ label: '认真倾听', hold: 600, recovery: 800 }, [
    // 微微歪头，慢慢眨一下眼，再轻轻点一下头
    { motion: head.head_tilt, intensity: 0.6 },
    { motion: eyes.slow_blink, delay: 400 },
    { motion: head.nod, intensity: 0.7, delay: 1000 },
  ]),
  act_cute: combine({ label: '撒娇', hold: 600, recovery: 800 }, [
    { motion: body.body_sway },
    { motion: head.head_tilt, intensity: 0.7 },
    { motion: mouth.smile },
  ]),
  relieved: combine({ label: '松了口气', hold: 1000, recovery: 900 }, [
    // 闭上眼睛，身体放松地沉下去，嘴角慢慢扬起
    { motion: eyes.close_eyes, delay: 100 },
    { motion: body.body_slump, intensity: 0.5 },
    { motion: mouth.smile, intensity: 0.6, delay: 300 },
  ]),
  drowsy: combine({ label: '犯困', hold: 600, recovery: 1000 }, [
    // 眼皮耷拉下来，头慢慢垂下、轻轻晃
    { motion: eyes.half_close_eyes },
    { motion: head.head_lower, intensity: 0.6, delay: 300 },
    { motion: head.head_sway, intensity: 0.6, delay: 300 },
  ]),
} satisfies Record<string, AtomicMotionDefinition>

const library = { ...head, ...eyes, ...gaze, ...mouth, ...body, ...compound }

export type AtomicMotionName = keyof typeof library

export const ATOMIC_MOTIONS: Record<AtomicMotionName, AtomicMotionDefinition> = library
