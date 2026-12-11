/**
 * 原子动作库：所有可播放的原子动作的定义（类型与轨迹工具见 atomic-motion-core.ts）
 *
 * 新增动作：在下面对应的分类中加一条即可，名称（键）会自动加入 AtomicMotionName。
 * 叠加轨迹直接写成函数，覆盖轨迹用 setTo / { set, weight }，两者的区别见 atomic-motion-core.ts。
 * 综合类的动作直接编排各个参数的轨迹（见文件末尾的 choreograph）
 *
 * 节奏上快起慢收，动作才显眼：摆到姿势、离开静止位置时快（toPose 与 keyframes 默认如此），
 * 回到静止位置时慢——摆姿势的动作，恢复时间（recovery）取摆到姿势所用时间（duration）的约 1.5～2 倍
 */
import {
  type AtomicMotionDefinition,
  type Curve,
  dip,
  envelope,
  type Keyframe,
  keyframes,
  onSide,
  PARAM_L_SIDE,
  PARAM_R_SIDE,
  pose,
  setTo,
  type SustainCurve,
  timeline,
  toPose,
  type Track,
  wave,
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
// 表达一种情绪或意图的完整动作：直接编排头、身体、眼睛、眉毛、嘴、脸红等参数的轨迹（按毫秒写关键帧，见 choreograph）。
// 编排时遵循几条动画的原则，动作才自然好看：
// - 预备：大动作之前先往反方向稍微动一下（点头前先微微抬头，甩头前先往回收一下，鞠躬前先挺一下身子）
// - 错开：眼睛先到、头随后、身体最后（蹦跳时反过来由身体带动头），各部分不同时起止
// - 过冲与回落：快速到位的动作稍微冲过头再回落停住；往复的动作一下比一下小
// - 保持时的微动（sustain）：停在最后的姿态时仍轻轻地晃，不会僵住
// 用到的参数全部是主要参数：综合动作完整地决定了用到的部位，会打断这些部位上别的动作（如还没做完的嘴角下垂），
// 也一律包含 ParamAngleY，新的综合动作总会接替正在做的综合动作，不会两个叠在一起

type Shape = (progress: number) => number

/** 编排一个综合动作：build 中用 t 按毫秒写关键帧（以 duration 换算成进度），返回各参数的轨迹与保持时的微动 */
function choreograph(
  base: Pick<AtomicMotionDefinition, 'label' | 'duration' | 'hold' | 'recovery'>,
  build: (t: (frames: Keyframe[]) => Shape) => { tracks: Record<string, Track>, sustain?: Record<string, SustainCurve> },
): AtomicMotionDefinition {
  return { ...base, category: 'compound', ...build((frames) => timeline(base.duration, frames)) }
}

/** 转向 direction 一侧（ParamAngleX、ParamBodyAngleX、ParamEyeBallX：正方向为屏幕右侧） */
const toward = (shape: Shape): Curve => (p, { side }) => side * shape(p)
/** 歪向 direction 一侧（ParamAngleZ、ParamBodyAngleZ：正方向为逆时针，即头顶倒向屏幕左侧） */
const tiltToward = (shape: Shape): Curve => (p, { side }) => -side * shape(p)
/** 几条叠加轨迹相加 */
const plus = (...curves: Curve[]): Curve => (p, context) => curves.reduce((sum, curve) => sum + curve(p, context), 0)
/** 固定频率的往复（笑得发颤、发抖）：每秒 hz 次，不随播放时间伸缩；乘上 envelope 渐入渐出 */
const oscillate = (amplitude: number, hz: number, envelope: Shape, phase = 0): Curve =>
  (p, { elapsed }) => amplitude * Math.sin(2 * Math.PI * hz * elapsed / 1000 + phase) * envelope(p)

// 左右成对的参数：两侧相同
const eyesOpen = (curve: Curve) => ({ ParamEyeLOpen: curve, ParamEyeROpen: curve })
const eyesSmile = (curve: Curve) => ({ ParamEyeLSmile: curve, ParamEyeRSmile: curve })
const brows = (curve: Curve) => ({ ParamBrowLY: curve, ParamBrowRY: curve })
/** 眼睛睁到模型允许的最大值（覆盖，期间不眨眼） */
const eyesWide = (weight: Curve) => ({
  ParamEyeLOpen: setTo((_, { max }) => max('ParamEyeLOpen', 1), weight),
  ParamEyeROpen: setTo((_, { max }) => max('ParamEyeROpen', 1), weight),
})
/** 眼睛开合拉到 value（覆盖） */
const eyesTo = (value: number, weight: Curve) => ({ ParamEyeLOpen: setTo(value, weight), ParamEyeROpen: setTo(value, weight) })

// 左右成对的参数：两侧不同。same 用在 direction 一侧，opposite 用在另一侧（单眼眨眼、单侧挑眉）
function bySide(left: string, right: string, same: Curve, opposite: Curve): Record<string, Curve> {
  return {
    [left]: (p, context) => (context.side === PARAM_L_SIDE ? same : opposite)(p, context),
    [right]: (p, context) => (context.side === PARAM_R_SIDE ? same : opposite)(p, context),
  }
}
const eyesOpenBySide = (same: Curve, opposite: Curve) => bySide('ParamEyeLOpen', 'ParamEyeROpen', same, opposite)
const browsBySide = (same: Curve, opposite: Curve) => bySide('ParamBrowLY', 'ParamBrowRY', same, opposite)

const compound = {
  think: choreograph({ label: '思考', duration: 900, hold: 2200, recovery: 1100 }, (t) => {
    const gaze = t([[0, 0], [350, 1], [900, 1]])
    return {
      tracks: {
        // 视线先望向斜上方，头随后跟过去、扬起、歪向同一侧，稍微冲过头再回落
        ParamEyeBallX: setTo(toward(() => 0.7), gaze),
        ParamEyeBallY: setTo(0.7, gaze),
        ParamAngleX: toward(t([[0, 0], [150, 0], [600, 12], [900, 11]])),
        ParamAngleY: t([[0, 0], [200, -2], [650, 9], [900, 8]]),
        ParamAngleZ: tiltToward(t([[0, 0], [100, 0], [550, 14], [900, 12]])),
        ParamBodyAngleZ: tiltToward(t([[0, 0], [300, 0], [900, 3]])),
        // 望去一侧的眉毛挑起，另一侧略微压低；嘴角抿平
        ...browsBySide(t([[0, 0], [400, 0.4], [900, 0.35]]), t([[0, 0], [400, -0.1], [900, -0.1]])),
        ParamMouthForm: t([[0, 0], [500, -0.35], [900, -0.3]]),
      },
      // 想着想着：视线在上方慢慢游移，头轻轻晃
      sustain: {
        ParamEyeBallX: wave(0.12, 3400),
        ParamEyeBallY: wave(0.08, 2600, 1),
        ParamAngleZ: wave(2.5, 5200, 0.5),
        ParamAngleX: wave(2, 4300, 2),
      },
    }
  }),

  happy_nod: choreograph({ label: '开心地点头', duration: 1100, hold: 900, recovery: 900 }, (t) => ({
    tracks: {
      // 笑容先出来：嘴角上扬、眼睛笑弯、眉毛舒展，脸颊微红
      ParamMouthForm: t([[0, 0], [250, 1], [1100, 1]]),
      ParamMouthOpenY: t([[0, 0], [300, 0.35], [1100, 0.25]]),
      ...eyesSmile(t([[0, 0], [300, 0.7], [1100, 0.6]])),
      ...eyesOpen(t([[0, 0], [300, -0.3], [1100, -0.25]])),
      ...brows(t([[0, 0], [250, 0.3], [1100, 0.25]])),
      ParamCheek: t([[0, 0], [500, 0.25], [1100, 0.25]]),
      // 再微微一抬头（预备），连点两下，第二下浅一些；身体晚一点跟着上下
      ParamAngleY: t([[0, 0], [150, 3], [330, -14], [560, 1], [760, -9], [1100, 0]]),
      ParamBodyAngleY: t([[0, 0], [210, 1], [400, -4], [630, 0.5], [830, -2.5], [1100, 0]]),
      ParamAngleZ: tiltToward(t([[0, 0], [400, 6], [1100, 5]])),
    },
    sustain: { ParamAngleZ: wave(1.5, 2400), ParamBodyAngleZ: wave(0.8, 2400, -0.6) },
  })),

  cheer: choreograph({ label: '雀跃', duration: 1100, hold: 600, recovery: 800 }, (t) => ({
    tracks: {
      // 先往下一蹲（预备），连着蹦两下，落地时稍微压一下
      ParamBodyAngleY: t([[0, 0], [120, -3], [270, 7], [430, -2], [580, 6], [740, -1.5], [900, 0.5], [1100, 0]]),
      // 头晚半拍跟着上下，每蹦一下歪向另一边
      ParamAngleY: t([[0, 0], [180, -3], [330, 6], [490, -3], [640, 5], [800, -1], [1100, 2]]),
      ParamAngleZ: tiltToward(t([[0, 0], [300, 7], [600, -5], [900, 4], [1100, 4]])),
      ParamBodyAngleZ: tiltToward(t([[0, 0], [350, 3], [650, -2.5], [950, 1.5], [1100, 1.5]])),
      // 笑得眼睛弯成一条缝、嘴巴张开，眉毛高高扬起
      ParamMouthForm: t([[0, 0], [150, 1], [1100, 1]]),
      ParamMouthOpenY: t([[0, 0], [200, 0.6], [1100, 0.45]]),
      ...eyesSmile(t([[0, 0], [200, 1], [1100, 1]])),
      ...eyesOpen(t([[0, 0], [200, -0.6], [1100, -0.55]])),
      ...brows(t([[0, 0], [200, 0.5], [1100, 0.4]])),
      ParamCheek: t([[0, 0], [400, 0.3], [1100, 0.3]]),
    },
    sustain: { ParamBodyAngleZ: wave(2, 1600), ParamAngleZ: wave(3, 1600, -0.5) },
  })),

  shy: choreograph({ label: '害羞', duration: 1600, hold: 1000, recovery: 1000 }, (t) => {
    const gaze = t([[0, 0], [200, 1], [1600, 1]])
    return {
      tracks: {
        // 视线先躲开、往下看，中途偷偷瞄你一眼，又赶紧躲开
        ParamEyeBallX: setTo(toward(t([[0, 0], [200, 0.8], [1050, 0.8], [1200, -0.5], [1400, -0.5], [1550, 0.75]])), gaze),
        ParamEyeBallY: setTo(t([[0, 0], [200, -0.4], [1050, -0.4], [1200, 0.35], [1400, 0.35], [1550, -0.35]]), gaze),
        // 头随后转开、低下，瞄你时稍微抬起；身子扭捏一下
        ParamAngleX: toward(t([[0, 0], [120, 0], [600, 14], [1600, 12]])),
        ParamAngleY: t([[0, 0], [150, 0], [650, -12], [1100, -10], [1250, -7], [1450, -7], [1600, -10]]),
        ParamAngleZ: tiltToward(t([[0, 0], [600, 8], [1600, 7]])),
        ParamBodyAngleX: toward(t([[0, 0], [300, 0], [800, 5], [1050, -1], [1300, 4], [1600, 3]])),
        // 脸慢慢红起来，嘴角带一点笑，眼睛微微眯起
        ParamCheek: t([[0, 0], [300, 0], [1000, 0.9], [1600, 0.9]]),
        ParamMouthForm: t([[0, 0], [500, 0.5], [1600, 0.45]]),
        ...eyesOpen(t([[0, 0], [400, -0.25], [1600, -0.2]])),
        ...eyesSmile(t([[0, 0], [600, 0.3], [1600, 0.3]])),
        ...brows(t([[0, 0], [400, 0.15], [1600, 0.15]])),
      },
      sustain: { ParamBodyAngleX: wave(1.5, 1800), ParamAngleZ: wave(1.2, 2600, 1) },
    }
  }),

  surprised: choreograph({ label: '吃惊', duration: 700, hold: 800, recovery: 800 }, (t) => ({
    tracks: {
      // 头猛地往后一缩、稍微回落停住，身子也跟着往后；眼睛一下子睁到最大，眉毛扬起，嘴巴张开
      ParamAngleY: t([[0, 0], [140, 9, easeOutCubic], [320, 6], [700, 7]]),
      ParamBodyAngleY: t([[0, 0], [170, 5, easeOutCubic], [380, 3], [700, 3.5]]),
      ...eyesWide(t([[0, 0], [100, 1], [700, 1]])),
      ...brows(t([[0, 0], [120, 0.8], [700, 0.7]])),
      ParamMouthOpenY: t([[0, 0], [150, 0.5], [400, 0.35], [700, 0.35]]),
      ParamMouthForm: t([[0, 0], [200, -0.25], [700, -0.2]]),
      // 回过神来，头微微歪过去
      ParamAngleZ: tiltToward(t([[0, 0], [250, 0], [700, 5]])),
    },
  })),

  scared: choreograph({ label: '害怕', duration: 1800, hold: 400, recovery: 900 }, (t) => {
    const shiver = t([[0, 0], [300, 0], [450, 1], [1500, 1], [1800, 0]])
    return {
      tracks: {
        // 先一惊（头往上一抬），随即缩起身子、低下头，慌张地左右看，浑身发抖
        ParamAngleY: t([[0, 0], [150, 4, easeOutCubic], [450, -9], [1800, -8]]),
        ParamBodyAngleY: t([[0, 0], [150, 2], [450, -6], [1800, -5]]),
        ParamAngleX: plus(toward(t([[0, 0], [400, -5], [1800, -4]])), oscillate(1, 10, shiver)),
        ParamBodyAngleX: oscillate(1.6, 10, shiver),
        ...eyesWide(t([[0, 0], [120, 1], [1800, 1]])),
        ParamEyeBallX: setTo(toward(t([[0, 0], [350, 0.5], [700, -0.45], [1050, 0.35], [1400, 0]])), t([[0, 0], [200, 1], [1800, 1]])),
        ...brows(t([[0, 0], [150, 0.7], [1800, 0.6]])),
        ParamMouthForm: t([[0, 0], [300, -0.5], [1800, -0.45]]),
        ParamMouthOpenY: t([[0, 0], [200, 0.25], [1800, 0.15]]),
      },
      sustain: { ParamBodyAngleX: wave(1.2, 100, 0, 300) },
    }
  }),

  deflated: choreograph({ label: '泄气', duration: 1200, hold: 1200, recovery: 1100 }, (t) => ({
    tracks: {
      // 头先微微一抬，随即像没了力气一样垂下去，触底轻轻弹一下；身体随后塌下去
      ParamAngleY: t([[0, 0], [120, 2], [460, -20, easeInQuad], [620, -16], [780, -19], [1200, -18]]),
      ParamBodyAngleY: t([[0, 0], [300, 0], [850, -6], [1200, -5.5]]),
      ParamAngleZ: tiltToward(t([[0, 0], [600, 4], [1200, 5]])),
      // 眼皮耷拉、视线垂下，嘴角下撇，叹出一口气
      ...eyesOpen(t([[0, 0], [400, -0.5], [1200, -0.45]])),
      ParamEyeBallY: t([[0, 0], [500, -0.3], [1200, -0.3]]),
      ...brows(t([[0, 0], [500, -0.2], [1200, -0.15]])),
      ParamMouthForm: t([[0, 0], [500, -0.5], [1200, -0.45]]),
      ParamMouthOpenY: t([[0, 0], [500, 0.25], [900, 0.05], [1200, 0]]),
    },
    sustain: { ParamBodyAngleY: wave(0.8, 3200) },
  })),

  puzzled: choreograph({ label: '疑惑', duration: 1000, hold: 1200, recovery: 900 }, (t) => ({
    tracks: {
      // 「嗯？」头歪过去，稍微冲过头再回来，身子也跟着歪一点
      ParamAngleZ: tiltToward(t([[0, 0], [350, 17], [520, 14], [1000, 15]])),
      ParamAngleX: toward(t([[0, 0], [400, 5], [1000, 4]])),
      ParamAngleY: t([[0, 0], [200, -2], [550, 2], [1000, 1]]),
      ParamBodyAngleZ: tiltToward(t([[0, 0], [200, 0], [650, 3], [1000, 3]])),
      // 歪向的一侧眯起眼、压低眉毛，另一侧的眉毛挑起；嘴角往下一撇
      ...eyesOpenBySide(t([[0, 0], [350, -0.45], [1000, -0.4]]), () => 0),
      ...browsBySide(t([[0, 0], [350, -0.3], [1000, -0.3]]), t([[0, 0], [350, 0.45], [1000, 0.4]])),
      ParamMouthForm: t([[0, 0], [400, -0.35], [1000, -0.3]]),
    },
    sustain: { ParamAngleZ: wave(1.5, 3000) },
  })),

  curious: choreograph({ label: '好奇', duration: 1000, hold: 1200, recovery: 900 }, (t) => {
    const focus = t([[0, 0], [300, 0.8], [1000, 0.8]])
    return {
      tracks: {
        // 身子先凑过来，头随后歪过去，「嗯？」地轻轻一点；眼睛睁大、盯着你看
        ParamBodyAngleY: t([[0, 0], [500, -5], [1000, -4.5]]),
        ParamBodyAngleZ: tiltToward(t([[0, 0], [500, 4], [1000, 4]])),
        ParamAngleZ: tiltToward(t([[0, 0], [150, 0], [600, 12], [800, 10], [1000, 11]])),
        ParamAngleY: t([[0, 0], [300, -3], [700, 2], [1000, 1]]),
        ParamEyeBallX: setTo(0, focus),
        ParamEyeBallY: setTo(0, focus),
        ...eyesOpen(t([[0, 0], [250, 0.15], [1000, 0.12]])),
        ...brows(t([[0, 0], [300, 0.5], [1000, 0.45]])),
        ParamMouthForm: t([[0, 0], [400, 0.25], [1000, 0.2]]),
        ParamMouthOpenY: t([[0, 0], [400, 0.12], [1000, 0.1]]),
      },
      sustain: { ParamAngleZ: wave(2, 2600), ParamBodyAngleZ: wave(1, 2600, -0.7) },
    }
  }),

  smug: choreograph({ label: '得意', duration: 900, hold: 1200, recovery: 900 }, (t) => ({
    tracks: {
      // 先微微低一下头（预备），再扬起下巴、把脸稍稍别开，挺起身子
      ParamAngleY: t([[0, 0], [150, -2], [450, 10], [900, 8]]),
      ParamAngleZ: tiltToward(t([[0, 0], [500, 6], [900, 5]])),
      ParamAngleX: toward(t([[0, 0], [500, -6], [900, -5]])),
      ParamBodyAngleY: t([[0, 0], [500, 4], [900, 3.5]]),
      // 眼睛半眯着、居高临下地斜眼看你，挑起一边眉毛，嘴角一勾
      ParamEyeBallX: setTo(toward(() => 0.35), t([[0, 0], [400, 0.8], [900, 0.8]])),
      ParamEyeBallY: t([[0, 0], [400, -0.25], [900, -0.25]]),
      ...eyesOpen(t([[0, 0], [400, -0.35], [900, -0.3]])),
      ...eyesSmile(t([[0, 0], [400, 0.3], [900, 0.3]])),
      ...browsBySide(t([[0, 0], [400, 0.45], [900, 0.4]]), t([[0, 0], [400, 0.1], [900, 0.1]])),
      ParamMouthForm: t([[0, 0], [350, 0.8], [900, 0.75]]),
    },
    sustain: { ParamAngleZ: wave(1.5, 2200) },
  })),

  sulk: choreograph({ label: '闹别扭', duration: 1600, hold: 1500, recovery: 1000 }, (t) => {
    const gaze = t([[0, 0], [250, 1], [1600, 1]])
    return {
      tracks: {
        // 把头扭开（先往回收一下再甩过去），身子随后也转开
        ParamAngleX: toward(t([[0, 0], [100, -2], [400, 18], [550, 15], [1600, 16]])),
        ParamAngleY: t([[0, 0], [400, -5], [1600, -4]]),
        ParamAngleZ: tiltToward(t([[0, 0], [400, -4], [1600, -3]])),
        ParamBodyAngleX: toward(t([[0, 0], [200, 0], [650, 7], [1600, 6]])),
        // 视线也躲开，中途偷瞄你一眼、看你有没有在意，又扭回去
        ParamEyeBallX: setTo(toward(t([[0, 0], [250, 0.8], [1000, 0.8], [1150, -0.6], [1350, -0.6], [1500, 0.8]])), gaze),
        ParamEyeBallY: setTo(-0.2, gaze),
        ParamMouthForm: t([[0, 0], [400, -0.7], [1600, -0.65]]),
        ...eyesOpen(t([[0, 0], [400, -0.2], [1600, -0.2]])),
        ...brows(t([[0, 0], [400, -0.25], [1600, -0.25]])),
        ParamCheek: t([[0, 0], [600, 0.3], [1600, 0.3]]),
      },
    }
  }),

  refuse: choreograph({ label: '拒绝', duration: 1000, hold: 600, recovery: 700 }, (t) => ({
    tracks: {
      // 闭着眼连连摇头，一下比一下小，最后睁眼看着你；身体晚一点跟着小幅转动
      ParamAngleX: toward(t([[0, 0], [130, 14], [330, -14], [520, 10], [700, -6], [850, 2], [1000, 0]])),
      ParamAngleY: t([[0, 0], [200, -4], [800, -4], [1000, -2]]),
      ParamBodyAngleX: toward(t([[0, 0], [190, 3], [390, -3], [580, 2], [760, -1], [1000, 0]])),
      ...eyesOpen(t([[0, 0], [150, -0.8], [700, -0.8], [900, -0.2], [1000, -0.15]])),
      ...brows(t([[0, 0], [250, -0.3], [1000, -0.3]])),
      ParamMouthForm: t([[0, 0], [250, -0.6], [1000, -0.55]]),
    },
  })),

  listen: choreograph({ label: '认真倾听', duration: 1800, hold: 800, recovery: 900 }, (t) => ({
    tracks: {
      // 微微歪头、身子往前凑，慢慢眨一下眼，再「嗯嗯」地轻轻点两下头
      ParamAngleZ: tiltToward(t([[0, 0], [500, 9], [1800, 8]])),
      ParamAngleY: t([[0, 0], [900, 0], [1100, -6], [1300, 0], [1480, -4], [1800, -1]]),
      ParamBodyAngleY: t([[0, 0], [600, -2], [1800, -2]]),
      ...eyesOpen(t([[0, 0], [350, -0.1], [500, -1], [650, -1], [850, -0.12], [1800, -0.1]])),
      ...eyesSmile(t([[0, 0], [500, 0.35], [1800, 0.35]])),
      ...brows(t([[0, 0], [400, 0.15], [1800, 0.15]])),
      ParamMouthForm: t([[0, 0], [500, 0.4], [1800, 0.4]]),
    },
    sustain: { ParamAngleZ: wave(1.2, 3000) },
  })),

  act_cute: choreograph({ label: '撒娇', duration: 1800, hold: 900, recovery: 900 }, (t) => ({
    tracks: {
      // 低着头抬眼看你，左右摇晃着身子，头和身体错开半拍
      ParamAngleY: t([[0, 0], [400, -6], [1800, -6]]),
      ParamAngleZ: tiltToward(t([[0, 0], [350, 10], [800, -8], [1250, 9], [1800, 6]])),
      ParamBodyAngleZ: tiltToward(t([[0, 0], [450, 4], [900, -3.5], [1350, 3.5], [1800, 2.5]])),
      ParamBodyAngleX: toward(t([[0, 0], [450, 3], [900, -3], [1350, 3], [1800, 2]])),
      ParamEyeBallY: setTo(0.45, t([[0, 0], [400, 0.9], [1800, 0.9]])),
      // 笑眯眯的，脸红红的
      ...eyesSmile(t([[0, 0], [400, 0.5], [1800, 0.5]])),
      ...eyesOpen(t([[0, 0], [400, -0.1], [1800, -0.1]])),
      ...brows(t([[0, 0], [400, 0.25], [1800, 0.25]])),
      ParamMouthForm: t([[0, 0], [300, 0.7], [1800, 0.7]]),
      ParamMouthOpenY: t([[0, 0], [300, 0.1], [1800, 0.1]]),
      ParamCheek: t([[0, 0], [600, 0.6], [1800, 0.6]]),
    },
    sustain: { ParamAngleZ: wave(2, 1800), ParamBodyAngleZ: wave(1.2, 1800, -0.8) },
  })),

  relieved: choreograph({ label: '松了口气', duration: 1800, hold: 1000, recovery: 1000 }, (t) => ({
    tracks: {
      // 先吸一口气（身子、头微微抬起，闭上眼），再长长地呼出来（身子松下去，头微低）
      ParamBodyAngleY: t([[0, 0], [450, 3], [1100, -4], [1800, -3]]),
      ParamAngleY: t([[0, 0], [450, 5], [1100, -5], [1800, -3]]),
      ParamAngleZ: tiltToward(t([[0, 0], [600, 0], [1100, 4], [1800, 5]])),
      ParamMouthOpenY: t([[0, 0], [500, 0], [700, 0.3], [1100, 0.1], [1300, 0]]),
      ...brows(t([[0, 0], [450, 0.2], [1100, -0.1], [1800, 0]])),
      // 闭着眼呼气，之后半睁开，露出微笑
      ...eyesTo(0, t([[0, 0], [300, 0], [500, 1], [1300, 1], [1700, 0.3], [1800, 0.3]])),
      ...eyesSmile(t([[0, 0], [1300, 0], [1700, 0.4]])),
      ParamMouthForm: t([[0, 0], [900, 0], [1500, 0.55], [1800, 0.5]]),
    },
    sustain: { ParamBodyAngleY: wave(0.8, 3500) },
  })),

  drowsy: choreograph({ label: '犯困', duration: 2600, hold: 600, recovery: 1100 }, (t) => ({
    tracks: {
      // 眼皮越来越沉，头慢慢垂下去，猛地一点头惊醒（眉毛一跳），又慢慢耷拉下来
      ...eyesOpen(t([[0, 0], [600, -0.55], [1500, -0.8], [1650, -0.1], [1800, -0.2], [2600, -0.6]])),
      ParamAngleY: t([[0, 0], [500, -3], [1500, -16, easeInQuad], [1650, -2, easeOutCubic], [1900, -4], [2600, -10]]),
      ParamAngleZ: tiltToward(t([[0, 0], [1500, 8], [1650, 2], [2600, 6]])),
      ParamBodyAngleY: t([[0, 0], [1500, -4], [1700, -1], [2600, -3]]),
      ...brows(t([[0, 0], [1500, -0.2], [1650, 0.3], [1900, 0], [2600, -0.15]])),
      ParamMouthOpenY: t([[0, 0], [1200, 0.15], [1650, 0], [2600, 0.1]]),
    },
    sustain: { ParamAngleZ: wave(1.5, 3200), ParamAngleY: wave(1.5, 4000, 1) },
  })),

  laugh: choreograph({ label: '大笑', duration: 1600, hold: 500, recovery: 900 }, (t) => {
    // 「哈哈哈」：每秒四五下的颤动，渐渐平息
    const ha = t([[0, 0], [200, 0], [350, 1], [1100, 0.8], [1600, 0]])
    return {
      tracks: {
        // 仰起头、身子往后，笑得一颤一颤
        ParamAngleY: plus(t([[0, 0], [200, 10], [1000, 8], [1600, 4]]), oscillate(2, 4.5, ha)),
        ParamBodyAngleY: plus(t([[0, 0], [200, 4], [1600, 2]]), oscillate(2.5, 4.5, ha, -0.5)),
        ParamAngleZ: tiltToward(t([[0, 0], [400, 7], [1600, 6]])),
        // 眼睛笑成弯弯的一条线，嘴巴张开、随着笑声一开一合
        ...eyesOpen(t([[0, 0], [150, -1], [1600, -1]])),
        ...eyesSmile(t([[0, 0], [150, 1], [1600, 1]])),
        ...brows(t([[0, 0], [200, 0.4], [1600, 0.35]])),
        ParamMouthForm: t([[0, 0], [150, 1], [1600, 1]]),
        ParamMouthOpenY: plus(t([[0, 0], [150, 0.5], [1300, 0.45], [1600, 0.3]]), oscillate(0.15, 4.5, ha)),
        ParamCheek: t([[0, 0], [500, 0.4], [1600, 0.4]]),
      },
      sustain: { ParamAngleZ: wave(1.5, 2000) },
    }
  }),

  giggle: choreograph({ label: '偷笑', duration: 1400, hold: 700, recovery: 800 }, (t) => {
    const chuckle = t([[0, 0], [250, 0], [400, 1], [1000, 1], [1400, 0]])
    const gaze = t([[0, 0], [250, 1], [1400, 1]])
    return {
      tracks: {
        // 把脸稍稍别开、低下头，抿着嘴「嘿嘿」地笑，肩膀一抖一抖
        ParamAngleX: toward(t([[0, 0], [350, 8], [1400, 7]])),
        ParamAngleY: plus(t([[0, 0], [350, -6], [1400, -5]]), oscillate(1.5, 6, chuckle)),
        ParamBodyAngleY: oscillate(1.8, 6, chuckle, -0.6),
        ParamBodyAngleZ: tiltToward(t([[0, 0], [400, 2], [1400, 2]])),
        ParamEyeBallX: setTo(toward(() => 0.5), gaze),
        ParamEyeBallY: setTo(-0.3, gaze),
        ...eyesSmile(t([[0, 0], [300, 0.6], [1400, 0.6]])),
        ...eyesOpen(t([[0, 0], [300, -0.4], [1400, -0.4]])),
        ParamMouthForm: t([[0, 0], [250, 0.9], [1400, 0.9]]),
        ParamCheek: t([[0, 0], [500, 0.35], [1400, 0.35]]),
      },
      sustain: { ParamAngleZ: wave(1, 2200) },
    }
  }),

  greet: choreograph({ label: '打招呼', duration: 1300, hold: 700, recovery: 900 }, (t) => ({
    tracks: {
      // 轻轻一蹲再弹起来，头歪向一侧、扬起笑脸，最后点一下头
      ParamBodyAngleY: t([[0, 0], [120, -2], [330, 4], [520, -1], [700, 0.5], [1300, 0]]),
      ParamAngleY: t([[0, 0], [150, -2], [380, 6], [600, 1], [850, -5], [1050, 1], [1300, 0]]),
      ParamAngleZ: tiltToward(t([[0, 0], [400, 10], [1300, 8]])),
      ParamAngleX: toward(t([[0, 0], [400, 4], [1300, 3]])),
      ParamBodyAngleZ: tiltToward(t([[0, 0], [450, 3], [1300, 2.5]])),
      // 眼睛先一亮，随即笑弯；眉毛扬起
      ...eyesOpen(t([[0, 0], [200, 0.1], [500, -0.3], [1300, -0.3]])),
      ...eyesSmile(t([[0, 0], [450, 0.8], [1300, 0.7]])),
      ...brows(t([[0, 0], [250, 0.6], [1300, 0.4]])),
      ParamMouthForm: t([[0, 0], [300, 1], [1300, 1]]),
      ParamMouthOpenY: t([[0, 0], [300, 0.45], [1300, 0.3]]),
    },
    sustain: { ParamAngleZ: wave(1.5, 2200) },
  })),

  bow: choreograph({ label: '鞠躬', duration: 1800, hold: 300, recovery: 800 }, (t) => ({
    tracks: {
      // 先稍微挺一下身子，再弯下腰、低下头（头晚一点），停一下，然后慢慢直起身
      ParamBodyAngleY: t([[0, 0], [150, 1.5], [600, -9], [1000, -9], [1500, 0.5], [1800, 0]]),
      ParamAngleY: t([[0, 0], [200, 2], [700, -22], [1050, -22], [1600, 1], [1800, 0]]),
      // 低头时闭上眼，直起身时带着微笑
      ...eyesOpen(t([[0, 0], [400, 0], [650, -1], [1100, -1], [1450, -0.2], [1800, -0.15]])),
      ...eyesSmile(t([[0, 0], [1300, 0], [1800, 0.4]])),
      ParamMouthForm: t([[0, 0], [600, 0.3], [1800, 0.6]]),
    },
  })),

  apologize: choreograph({ label: '道歉', duration: 1700, hold: 1000, recovery: 1000 }, (t) => ({
    tracks: {
      // 低下头、身子微微前倾，眉毛抬起一脸歉意，视线先落到下方，过一会儿怯怯地抬眼看你
      ParamAngleY: t([[0, 0], [500, -14], [1700, -12]]),
      ParamBodyAngleY: t([[0, 0], [200, 0], [650, -5], [1700, -4]]),
      ParamAngleZ: tiltToward(t([[0, 0], [600, 5], [1700, 6]])),
      ParamEyeBallY: setTo(t([[0, 0], [300, -0.6], [1000, -0.6], [1300, 0.45]]), t([[0, 0], [300, 1], [1700, 1]])),
      ...brows(t([[0, 0], [400, 0.35], [1700, 0.4]])),
      ...eyesOpen(t([[0, 0], [400, -0.2], [1700, -0.15]])),
      ParamMouthForm: t([[0, 0], [500, -0.45], [1700, -0.4]]),
    },
    sustain: { ParamAngleZ: wave(1, 3000) },
  })),

  determined: choreograph({ label: '下定决心', duration: 1100, hold: 900, recovery: 800 }, (t) => {
    const focus = t([[0, 0], [300, 0.7], [1100, 0.7]])
    return {
      tracks: {
        // 先吸一口气挺起身子，再「嗯！」地用力一点头、身子前倾，盯着你
        ParamBodyAngleY: t([[0, 0], [250, 3], [500, -4, easeOutCubic], [1100, -3]]),
        ParamAngleY: t([[0, 0], [250, 5], [480, -10, easeOutCubic], [650, -6], [1100, -5]]),
        ParamEyeBallX: setTo(0, focus),
        ParamEyeBallY: setTo(0.25, focus),
        // 眉毛压低、眼神坚定，嘴角带着自信
        ...brows(t([[0, 0], [250, 0.3], [500, -0.45], [1100, -0.4]])),
        ...eyesOpen(t([[0, 0], [250, 0.1], [500, -0.2], [1100, -0.2]])),
        ParamMouthForm: t([[0, 0], [500, 0.35], [1100, 0.3]]),
      },
    }
  }),

  sigh: choreograph({ label: '叹气', duration: 2000, hold: 800, recovery: 1100 }, (t) => ({
    tracks: {
      // 深吸一口气（身子、头抬起），再「唉——」地呼出来，整个人垮下去
      ParamBodyAngleY: t([[0, 0], [600, 3.5], [1400, -5], [2000, -4]]),
      ParamAngleY: t([[0, 0], [600, 6], [1400, -9], [2000, -7]]),
      ParamAngleZ: tiltToward(t([[0, 0], [700, 0], [1400, 6], [2000, 5]])),
      ...eyesOpen(t([[0, 0], [600, -0.3], [1200, -0.7], [2000, -0.5]])),
      ParamEyeBallY: t([[0, 0], [700, 0], [1400, -0.3], [2000, -0.25]]),
      ...brows(t([[0, 0], [600, 0.15], [1400, -0.2], [2000, -0.15]])),
      ParamMouthOpenY: t([[0, 0], [700, 0.05], [900, 0.35], [1400, 0.1], [1700, 0]]),
      ParamMouthForm: t([[0, 0], [1200, -0.4], [2000, -0.35]]),
    },
    sustain: { ParamBodyAngleY: wave(0.6, 3600) },
  })),

  embarrassed: choreograph({ label: '尴尬', duration: 1400, hold: 1000, recovery: 900 }, (t) => {
    const gaze = t([[0, 0], [250, 1], [1400, 1]])
    return {
      tracks: {
        // 歪着头「嘿嘿」干笑两声，视线飘向一边
        ParamAngleZ: tiltToward(t([[0, 0], [400, 9], [1400, 8]])),
        ParamAngleX: toward(t([[0, 0], [400, 4], [1400, 3]])),
        ParamAngleY: t([[0, 0], [300, -2], [550, 1], [800, -2], [1050, 0], [1400, -1]]),
        ParamBodyAngleY: t([[0, 0], [500, 1], [700, -0.5], [900, 0.8], [1100, 0]]),
        ParamEyeBallX: setTo(toward(() => 0.6), gaze),
        ParamEyeBallY: setTo(0.25, gaze),
        // 眉毛抬起、嘴角僵硬地笑着，脸有点红
        ...brows(t([[0, 0], [300, 0.45], [1400, 0.4]])),
        ...eyesOpen(t([[0, 0], [400, -0.15], [1400, -0.15]])),
        ...eyesSmile(t([[0, 0], [400, 0.2], [1400, 0.2]])),
        ParamMouthForm: t([[0, 0], [400, 0.5], [1400, 0.45]]),
        ParamMouthOpenY: t([[0, 0], [400, 0.12], [1400, 0.1]]),
        ParamCheek: t([[0, 0], [600, 0.3], [1400, 0.3]]),
      },
      sustain: { ParamAngleZ: wave(1, 2500) },
    }
  }),

  pout: choreograph({ label: '委屈', duration: 1500, hold: 1000, recovery: 900 }, (t) => ({
    tracks: {
      // 低着头、可怜巴巴地抬眼看你，撅着嘴左右晃晃脑袋
      ParamAngleY: t([[0, 0], [400, -8], [1500, -7]]),
      ParamAngleZ: tiltToward(t([[0, 0], [350, 5], [650, -5], [950, 4], [1250, -2], [1500, 3]])),
      ParamBodyAngleZ: tiltToward(t([[0, 0], [450, 2], [750, -2], [1050, 1.5], [1500, 1]])),
      ParamEyeBallY: setTo(0.5, t([[0, 0], [350, 0.9], [1500, 0.9]])),
      ...brows(t([[0, 0], [300, 0.45], [1500, 0.45]])),
      ParamMouthForm: t([[0, 0], [400, -0.65], [1500, -0.6]]),
      ParamCheek: t([[0, 0], [600, 0.4], [1500, 0.4]]),
    },
    sustain: { ParamAngleZ: wave(1, 2600) },
  })),

  eager: choreograph({ label: '期待', duration: 1400, hold: 900, recovery: 900 }, (t) => {
    const bounce = t([[0, 0], [300, 0], [450, 1], [1000, 1], [1400, 0]])
    const focus = t([[0, 0], [300, 0.7], [1400, 0.7]])
    return {
      tracks: {
        // 身子往前凑，眼睛闪闪发亮地盯着你，兴奋得一颠一颠
        ParamBodyAngleY: plus(t([[0, 0], [350, -5], [1400, -4.5]]), oscillate(1.5, 5, bounce)),
        ParamAngleY: plus(t([[0, 0], [350, 3], [1400, 2]]), oscillate(1.5, 5, bounce, -0.6)),
        ParamAngleZ: tiltToward(t([[0, 0], [400, 6], [1400, 5]])),
        ...eyesWide(t([[0, 0], [150, 0.8], [1400, 0.8]])),
        ParamEyeBallX: setTo(0, focus),
        ParamEyeBallY: setTo(0, focus),
        ...brows(t([[0, 0], [200, 0.55], [1400, 0.5]])),
        ParamMouthForm: t([[0, 0], [250, 0.9], [1400, 0.9]]),
        ParamMouthOpenY: t([[0, 0], [250, 0.4], [1400, 0.35]]),
        ParamCheek: t([[0, 0], [500, 0.25], [1400, 0.25]]),
      },
      sustain: { ParamBodyAngleY: wave(1, 450), ParamAngleZ: wave(1.5, 1800) },
    }
  }),

  nervous: choreograph({ label: '紧张', duration: 1600, hold: 800, recovery: 800 }, (t) => {
    const tremble = t([[0, 0], [200, 0], [400, 1], [1300, 1], [1600, 0]])
    return {
      tracks: {
        // 眼睛慌张地左右乱瞟，头一顿一顿地跟着转，身子绷紧、微微发抖
        ParamEyeBallX: setTo(
          toward(t([[0, 0], [150, 0.7], [400, 0.7], [520, -0.6], [800, -0.6], [920, 0.5], [1150, 0.5], [1300, 0]])),
          t([[0, 0], [150, 1], [1600, 1]]),
        ),
        ParamAngleX: toward(t([[0, 0], [230, 6], [480, 6], [600, -5], [880, -5], [1000, 4], [1230, 4], [1380, 0]])),
        ParamAngleY: t([[0, 0], [300, -3], [1600, -3]]),
        ParamBodyAngleY: t([[0, 0], [300, -2], [1600, -2]]),
        ParamBodyAngleX: oscillate(0.8, 11, tremble),
        ...brows(t([[0, 0], [200, 0.5], [1600, 0.5]])),
        ...eyesOpen(t([[0, 0], [200, 0.12], [1600, 0.1]])),
        ParamMouthForm: t([[0, 0], [300, -0.3], [1600, -0.3]]),
        ParamMouthOpenY: t([[0, 0], [300, 0.12], [1600, 0.12]]),
      },
      sustain: { ParamBodyAngleX: wave(0.6, 95, 0, 300) },
    }
  }),

  angry: choreograph({ label: '生气', duration: 1100, hold: 1200, recovery: 900 }, (t) => {
    const huff = t([[0, 0], [450, 0], [550, 1], [900, 0.3], [1100, 0]])
    const focus = t([[0, 0], [300, 0.8], [1100, 0.8]])
    return {
      tracks: {
        // 头一沉、身子往前压，皱着眉瞪着你，气得脑袋直抖
        ParamAngleY: t([[0, 0], [150, 3], [450, -7, easeOutCubic], [1100, -6]]),
        ParamBodyAngleY: t([[0, 0], [200, 1], [500, -4], [1100, -3.5]]),
        ParamAngleZ: tiltToward(t([[0, 0], [500, -3], [1100, -3]])),
        ParamAngleX: oscillate(1.2, 7, huff),
        ParamEyeBallX: setTo(0, focus),
        ParamEyeBallY: setTo(0.15, focus),
        ...brows(t([[0, 0], [300, -0.7], [1100, -0.65]])),
        ...eyesOpen(t([[0, 0], [300, -0.3], [1100, -0.28]])),
        ParamMouthForm: t([[0, 0], [300, -0.85], [1100, -0.8]]),
        ParamCheek: t([[0, 0], [500, 0.35], [1100, 0.35]]),
      },
      sustain: { ParamAngleX: wave(0.5, 150, 0, 300) },
    }
  }),

  sad: choreograph({ label: '难过', duration: 2000, hold: 1500, recovery: 1200 }, (t) => {
    const gaze = t([[0, 0], [800, 1, easeInOutSine], [2000, 1]])
    return {
      tracks: {
        // 慢慢垂下头、视线落到下方，中途缓缓眨一下眼，身子也沉下去
        ParamAngleY: t([[0, 0], [1200, -12, easeInOutSine], [2000, -11]]),
        ParamAngleZ: tiltToward(t([[0, 0], [1400, 7, easeInOutSine], [2000, 6]])),
        ParamBodyAngleY: t([[0, 0], [1500, -3.5, easeInOutSine], [2000, -3]]),
        ParamEyeBallX: setTo(toward(() => 0.2), gaze),
        ParamEyeBallY: setTo(-0.5, gaze),
        ...eyesOpen(t([[0, 0], [900, -0.35], [1150, -1], [1350, -1], [1600, -0.4]])),
        ...brows(t([[0, 0], [800, 0.2], [2000, 0.2]])),
        ParamMouthForm: t([[0, 0], [1000, -0.6, easeInOutSine], [2000, -0.55]]),
      },
      sustain: { ParamBodyAngleY: wave(0.6, 4000), ParamAngleZ: wave(0.8, 5000, 1) },
    }
  }),

  hmph: choreograph({ label: '哼', duration: 1500, hold: 1200, recovery: 1000 }, (t) => ({
    tracks: {
      // 「哼！」闭上眼、扬起下巴把头甩开（先往回收一下），稍微冲过头再停住，身子随后转开
      ParamAngleX: toward(t([[0, 0], [100, -3], [350, 20], [480, 16], [1500, 17]])),
      ParamAngleY: t([[0, 0], [100, -2], [350, 9], [480, 7], [1500, 8]]),
      ParamAngleZ: tiltToward(t([[0, 0], [350, -6], [1500, -5]])),
      ParamBodyAngleX: toward(t([[0, 0], [200, 0], [550, 5], [1500, 4.5]])),
      // 头转向 direction 一侧时，另一侧的眼睛离你近：它偷偷睁开一半，斜着瞄你
      ...eyesOpenBySide(t([[0, 0], [250, -1], [1500, -1]]), t([[0, 0], [250, -1], [1000, -1], [1250, -0.5]])),
      ParamEyeBallX: setTo(toward(() => -0.8), t([[0, 0], [1000, 0], [1200, 1], [1500, 1]])),
      ...brows(t([[0, 0], [350, -0.2], [1500, -0.2]])),
      ParamMouthForm: t([[0, 0], [350, -0.5], [1500, -0.45]]),
      ParamCheek: t([[0, 0], [600, 0.5], [1500, 0.5]]),
    },
  })),

  yawn: choreograph({ label: '打哈欠', duration: 2400, hold: 300, recovery: 900 }, (t) => ({
    tracks: {
      // 慢慢张大嘴、仰起头、使劲闭上眼，到顶停一下，合上嘴后轻轻甩甩头
      ParamAngleY: t([[0, 0], [1100, 10, easeInOutSine], [1500, 11], [2000, -2], [2400, -1]]),
      ParamAngleZ: tiltToward(t([[0, 0], [1100, 6], [1500, 7], [2000, 1], [2400, 2]])),
      ParamAngleX: toward(t([[0, 0], [1800, 0], [1950, 3], [2100, -3], [2250, 1.5], [2400, 0]])),
      ParamBodyAngleY: t([[0, 0], [1100, 4, easeInOutSine], [1500, 4.5], [2000, -1], [2400, 0]]),
      ParamMouthOpenY: t([[0, 0], [300, 0.1], [1100, 0.9, easeInOutSine], [1500, 0.9], [1900, 0.05], [2400, 0]]),
      ParamMouthForm: t([[0, 0], [1100, -0.2], [1600, -0.2], [2400, 0.1]]),
      ...eyesOpen(t([[0, 0], [500, -0.3], [1000, -1], [1600, -1], [2000, -0.4], [2400, -0.35]])),
      ...brows(t([[0, 0], [1000, 0.4], [1600, 0.4], [2000, 0], [2400, -0.1]])),
    },
  })),

  amazed: choreograph({ label: '惊叹', duration: 1600, hold: 1000, recovery: 900 }, (t) => {
    const focus = t([[0, 0], [400, 0.6], [1600, 0.6]])
    return {
      tracks: {
        // 「哇——」眼睛越睁越大、嘴巴张成 O 形，头先往后一仰，再忍不住凑近，最后笑出来
        ParamAngleY: t([[0, 0], [300, 6], [1000, 2], [1600, 1]]),
        ParamBodyAngleY: t([[0, 0], [300, 3], [1000, -3], [1600, -3]]),
        ParamAngleZ: tiltToward(t([[0, 0], [800, 0], [1600, 5]])),
        ...eyesWide(t([[0, 0], [300, 1], [1600, 0.9]])),
        ParamEyeBallX: setTo(0, focus),
        ParamEyeBallY: setTo(0, focus),
        ...brows(t([[0, 0], [300, 0.75], [1600, 0.6]])),
        ParamMouthOpenY: t([[0, 0], [350, 0.45], [1000, 0.4], [1600, 0.25]]),
        ParamMouthForm: t([[0, 0], [350, -0.25], [900, -0.1], [1600, 0.6]]),
        ParamCheek: t([[0, 0], [1000, 0], [1600, 0.25]]),
      },
      sustain: { ParamAngleZ: wave(1, 2600) },
    }
  }),

  shrug: choreograph({ label: '无所谓', duration: 1200, hold: 900, recovery: 800 }, (t) => {
    const gaze = t([[0, 0], [300, 1], [1200, 1]])
    return {
      tracks: {
        // 耸一下肩（身子一提再落下），歪着头、挑起眉毛，眼睛往斜上方一瞟：谁知道呢
        ParamBodyAngleY: t([[0, 0], [350, 4], [700, 4], [1000, -0.5], [1200, 0]]),
        ParamAngleZ: tiltToward(t([[0, 0], [400, 12], [1200, 10]])),
        ParamAngleX: toward(t([[0, 0], [400, -4], [1200, -3]])),
        ParamAngleY: t([[0, 0], [350, 3], [1200, 0]]),
        ParamEyeBallX: setTo(toward(() => 0.4), gaze),
        ParamEyeBallY: setTo(0.35, gaze),
        ...brows(t([[0, 0], [300, 0.55], [800, 0.5], [1200, 0.3]])),
        ...eyesOpen(t([[0, 0], [350, -0.3], [1200, -0.35]])),
        ParamMouthForm: t([[0, 0], [400, 0.2], [1200, 0.15]]),
      },
    }
  }),

  playful: choreograph({ label: '俏皮', duration: 1100, hold: 1000, recovery: 900 }, (t) => ({
    tracks: {
      // 头一歪（先往反方向带一下），身子轻轻一弹
      ParamAngleZ: tiltToward(t([[0, 0], [100, -2], [350, 12], [500, 9], [1100, 10]])),
      ParamAngleY: t([[0, 0], [200, -1], [420, 4], [700, 0], [1100, 1]]),
      ParamBodyAngleY: t([[0, 0], [150, -1.5], [380, 3.5], [600, -0.5], [800, 0.5], [1100, 0]]),
      // 歪向的一侧眨一下眼（闭上停一下再睁开），另一只眼笑弯；眨眼那侧的眉毛压低，另一侧扬起
      ...eyesOpenBySide(t([[0, 0], [250, -1], [750, -1], [1000, -0.3]]), t([[0, 0], [250, -0.2], [1100, -0.2]])),
      ...eyesSmile(t([[0, 0], [250, 0.6], [1100, 0.6]])),
      ...browsBySide(t([[0, 0], [250, -0.3], [1100, -0.15]]), t([[0, 0], [250, 0.35], [1100, 0.3]])),
      ParamMouthForm: t([[0, 0], [250, 1], [1100, 1]]),
      ParamMouthOpenY: t([[0, 0], [250, 0.3], [1100, 0.2]]),
      ParamCheek: t([[0, 0], [400, 0.3], [1100, 0.3]]),
    },
    sustain: { ParamAngleZ: wave(1.2, 2000) },
  })),

  comfort: choreograph({ label: '温柔安慰', duration: 2000, hold: 1000, recovery: 1100 }, (t) => ({
    tracks: {
      // 缓缓歪头、身子微微靠近，慢慢点一下头、同时闭一下眼：没关系的
      ParamAngleZ: tiltToward(t([[0, 0], [700, 8, easeInOutSine], [2000, 7]])),
      ParamAngleY: t([[0, 0], [800, 0], [1200, -6, easeInOutSine], [1600, -1], [2000, -2]]),
      ParamBodyAngleY: t([[0, 0], [900, -2.5, easeInOutSine], [2000, -2]]),
      ...eyesOpen(t([[0, 0], [500, -0.15], [1050, -1], [1300, -1], [1650, -0.2]])),
      ...eyesSmile(t([[0, 0], [700, 0.5], [2000, 0.5]])),
      ...brows(t([[0, 0], [600, 0.2], [2000, 0.2]])),
      ParamMouthForm: t([[0, 0], [700, 0.6], [2000, 0.6]]),
    },
    sustain: { ParamAngleZ: wave(1, 3500), ParamBodyAngleY: wave(0.5, 3500, 1.5) },
  })),

  hum: choreograph({ label: '哼歌', duration: 3200, recovery: 700 }, (t) => {
    const groove = t([[0, 0], [400, 1], [2800, 1], [3200, 0]])
    // 每拍 625 毫秒（每分钟 96 拍）：头和身子左右摆一个来回用两拍（身子晚一点），每拍轻轻点一下头
    const sway = (amplitude: number, lag = 0): Curve =>
      (p, { side, elapsed }) => -side * amplitude * Math.sin(2 * Math.PI * (elapsed - lag) / 1250) * groove(p)
    return {
      tracks: {
        ParamAngleZ: sway(7),
        ParamBodyAngleZ: sway(3, 120),
        ParamAngleY: (p, { elapsed }) => -2.5 * (1 - Math.cos(2 * Math.PI * elapsed / 625)) / 2 * groove(p),
        // 闭着眼，笑眯眯的
        ...eyesOpen(t([[0, 0], [400, -1], [2800, -1], [3200, 0]])),
        ...eyesSmile(t([[0, 0], [400, 0.8], [2800, 0.8], [3200, 0]])),
        ParamMouthForm: t([[0, 0], [400, 0.7], [2800, 0.7], [3200, 0]]),
      },
    }
  }),
} satisfies Record<string, AtomicMotionDefinition>

const library = { ...head, ...eyes, ...gaze, ...mouth, ...body, ...compound }

export type AtomicMotionName = keyof typeof library

export const ATOMIC_MOTIONS: Record<AtomicMotionName, AtomicMotionDefinition> = library
