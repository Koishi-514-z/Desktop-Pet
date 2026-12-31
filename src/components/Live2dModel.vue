<script setup lang="ts">
/**
 * Live2D 模型渲染组件
 * 基于 pixi.js + pixi-live2d-display(cubism4) 实现
 *
 * 已启用的渲染/交互特性：
 * - 模型加载、纹理渲染、透明背景
 * - 自动待机动作循环、眨眼、呼吸、物理摆动（由内部 Ticker 自动驱动）
 * - 视线跟随鼠标 (focus)
 * - 点击/拖拽命中检测，触发对应动作组 (hit area -> motion)
 * - 表情切换 (expression)
 * - 原子动作（点头等，直接插值模型基本参数，叠加在当前动作之上）
 * - 鼠标拖拽移动模型、滚轮缩放模型
 * - 自适应窗口大小变化
 * - 用快捷键隐藏 / 重新显示（不卸载模型）
 * - 与 Pinia store 双向同步（位置、缩放、可用动作/表情/碰撞区域列表）
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as PIXI from 'pixi.js'
import { Live2DModel, MotionPriority, SoundManager, Cubism4ModelSettings, Cubism4InternalModel, InternalModel, type Cubism4MotionManager } from 'pixi-live2d-display/cubism4'
import { useLive2dStore, defaultModels, type Live2dMotion } from '@/stores/live2d'
import { useLive2DAtomicMotion, useLive2DEyeFocus } from '@/composables/animation'
import { clamp, randInt } from '@/utils/math'
import { useAudioStore } from '@/stores/audio'
import { useSceneStore } from '@/stores/scene'
import { isTauri, PASSTHROUGH_ATTR, setModelHitTester, useDesktopCursor } from '@/composables/desktop'
import { patchLive2dMaskLimit } from '@/utils/live2d-mask-patch'
import { patchLive2dPhysics } from '@/utils/live2d-physics-patch'

type CubismModel = Cubism4InternalModel['coreModel']

// 让 pixi-live2d-display 使用 PIXI 的 Ticker 自动驱动模型更新
// （眨眼、呼吸、物理、待机动作等都依赖这个心跳）
Live2DModel.registerTicker(PIXI.Ticker)

// 允许遮罩数量超过 64 个的模型正常渲染（否则报 Cannot read properties of undefined (reading 'R')）
patchLive2dMaskLimit()

// 物理模拟不再每帧新建大量临时对象（物理组多的模型会因此每隔几十秒卡顿几秒，见 utils/live2d-physics-patch.ts）
patchLive2dPhysics()

// 为模型贴图开启 mipmap，缩小显示时通过多级纹理采样减少模糊/锯齿
PIXI.settings.MIPMAP_TEXTURES = PIXI.MIPMAP_MODES.ON

const live2dStore = useLive2dStore()
const audioStore = useAudioStore()
const sceneStore = useSceneStore()

// 容器与 PIXI 应用实例
const containerRef = ref<HTMLDivElement>()
const app = ref<PIXI.Application | null>(null)
const model = ref<Live2DModel | null>(null)

// 模型按窗口自适应后的基础缩放比例
const baseScale = ref<number>(1)

// 拖拽状态
const dragging = ref<boolean>(false)
const dragOffset = ref<{ x: number, y: number }>({ x: 0, y: 0 })

// 拖拽、滚轮缩放时先只改画面上的模型，位置与缩放最多每隔这么久写回一次 store（松开鼠标时立即写回）。
// store 中的模型列表会被深度侦听、整体保存到 localStorage（连同每个模型的动作列表，十几万字），
// 写一次要十毫秒左右，拖拽时每动一下都写会让画面明显卡顿
const TRANSFORM_SAVE_INTERVAL = 200
let pendingTransform: { position?: { x: number, y: number }, scale?: number } = {}
let lastTransformSaveAt = 0
let transformSaveTimer: ReturnType<typeof setTimeout> | undefined

function saveTransform() {
  clearTimeout(transformSaveTimer)
  transformSaveTimer = undefined
  lastTransformSaveAt = performance.now()
  const { position, scale } = pendingTransform
  pendingTransform = {}
  if (position) live2dStore.position = position
  if (scale !== undefined) live2dStore.scale = scale
}

function queueTransformSave(patch: typeof pendingTransform) {
  pendingTransform = { ...pendingTransform, ...patch }
  const wait = TRANSFORM_SAVE_INTERVAL - (performance.now() - lastTransformSaveAt)
  if (wait <= 0) saveTransform()
  else transformSaveTimer ??= setTimeout(saveTransform, wait)
}

// 切换模型时丢掉还没写回的位置与缩放：此时 store 中的当前模型已经换成了新模型
function cancelTransformSave() {
  clearTimeout(transformSaveTimer)
  transformSaveTimer = undefined
  pendingTransform = {}
}

// 隐藏模型时的帧率（PIXI 允许的最低值）：动作、表情照常推进，重新显示时不会跳变，
// 又不会为看不见的画面一直占用显卡
const HIDDEN_FPS = 10

function applyMaxFPS() {
  if (!app.value) return
  app.value.ticker.maxFPS = sceneStore.modelVisible ? sceneStore.maxFPS : HIDDEN_FPS
}

const localCurrentMotion = ref<{ group: string, index: number }>({ group: 'Idle', index: 0 })

const moveCursorTimestamp = ref(Date.now())

const eyeFocus = useLive2DEyeFocus()

// 原子动作（点头等）：直接插值模型的基本参数，叠加在当前动作之上
const atomicMotion = useLive2DAtomicMotion()

// 实时记录鼠标在画布坐标系中的位置，供每帧的视线跟随逻辑使用
const pointer = ref<{ x: number, y: number }>({ x: 0, y: 0 })

// 桌面窗口中轮询得到的全局鼠标坐标：开启鼠标穿透后网页收不到 pointermove，
// 用它驱动视线跟随，使模型能注视整个桌面上的鼠标
const desktopCursor = useDesktopCursor()

// 鼠标位置下的模型像素命中结果，在每帧渲染完成后采样，供鼠标穿透判断使用
const HIT_ALPHA_THRESHOLD = 16
const HIT_SAMPLE_INTERVAL = 30
const hitPixel = new Uint8Array(4)
let modelHit = false
let lastHitSampleAt = 0

// 常驻表情（exp3.json）中的参数。pixi-live2d-display 同一时间只能播放一个表情，
// 所以常驻表情不走表情管理器，而是每帧在模型更新前直接叠加到参数上
interface ExpressionParameter {
  Id: string
  Value: number
  Blend?: 'Add' | 'Multiply' | 'Overwrite'
}
let persistentParameters: ExpressionParameter[] = []
// 每次加载常驻表情时递增，用来丢弃已过期的加载结果（期间切换了模型或修改了设置）
let persistentLoadId = 0

/**
 * 根据画布尺寸与模型原始尺寸，计算让模型完整显示的基础缩放
 */
function fitModelToCanvas() {
  if (!app.value || !model.value) return

  const { width: viewW, height: viewH } = app.value.renderer
  const { width: modelW, height: modelH } = model.value
  const { x: modelScaleX, y: modelScaleY } = model.value.scale

  // 排除模型自身 scale 的影响，得到模型的初始尺寸
  const baseModelW = modelW / modelScaleX
  const baseModelH = modelH / modelScaleY

  // 取宽高比中较小的一个，保证模型完整显示在画布内
  baseScale.value = Math.min(viewW / baseModelW, viewH / baseModelH)

  applyTransform()
}

/**
 * 将 live2dStore 中保存的 scale / position 应用到模型上
 */
function applyTransform() {
  if (!app.value || !model.value) return

  const finalScale = baseScale.value * live2dStore.scale
  model.value.scale.set(finalScale)

  model.value.position.set(live2dStore.position.x, live2dStore.position.y)
}

/**
 * 从模型设置中读取可用动作组、表情、碰撞区域，写入 live2dStore 供 UI 选择
 */
function syncModelMeta() {
  if (!model.value) return

  const motionManager = model.value.internalModel.motionManager

  // 动作列表
  const motions: Live2dMotion[] = []
  for (const [group, defs] of Object.entries(motionManager.definitions)) {
    defs?.forEach((motion: any, index: number) => {
      motions.push({
        group,
        index,
        fileName: motion.File,
        tags: motion.Tags,
      })
    })
  }
  live2dStore.availableMotions = motions

  // 表情列表
  const expressionDefs = motionManager.expressionManager?.definitions ?? []
  live2dStore.availableExpressions = expressionDefs.map((def) => ({
    name: def.Name,
    fileName: def.File,
    tags: def.Tags,
  }))

  // 碰撞区域列表，附带 model.json 中自定义的 Motion 字段（点击该区域触发的动作组）
  // 部分模型的 model3.json 没有 HitAreas 字段，按空列表处理
  const settings = model.value.internalModel.settings as Cubism4ModelSettings
  const rawHitAreas: any[] = (settings as any).json?.HitAreas ?? []
  live2dStore.availableHitAreas = rawHitAreas.map((area: any) => ({
    name: area.Name,
    id: area.Id,
    motion: area.Motion,
  }))
}

// 被停止、正在渐出的动作（见 live2dStore.motionStop）：不再挡着新的动作，新动作开始时它接着渐出
let fadingMotion: { group: string, index: number } | null = null

/**
 * 当前是否有非 idle 的动作正在播放（正在渐出的不算），或正在加载、即将播放
 */
function isPlayingNonIdleMotion() {
  if (!model.value) return false
  const { state, groups } = model.value.internalModel.motionManager
  const fading = state.currentGroup === fadingMotion?.group && state.currentIndex === fadingMotion?.index
  const playing = state.currentPriority !== MotionPriority.NONE
    && state.currentGroup !== undefined
    && state.currentGroup !== groups.idle
    && !fading
  const reserved = state.reservePriority !== MotionPriority.NONE
    && state.reservedGroup !== undefined
    && state.reservedGroup !== groups.idle
  return playing || reserved
}

/**
 * 播放指定动作。正在播放（或加载）非 idle 的动作时，忽略新的动作，避免打断
 * 注：motionFinish 回调中切回 idle 的请求经由 watch 异步触发，此时上一个动作的状态已被清除，不会被拦截
 */
async function playMotion(group: string, index?: number, priority = MotionPriority.NORMAL) {
  if (!model.value) return
  if (isPlayingNonIdleMotion()) {
    return
  }
  await model.value.motion(group, index, priority)
}

/**
 * 切换表情。名称为空（模型没有设置默认表情）时，恢复模型原本的样子
 */
async function playExpression(name: string) {
  if (!model.value) return
  if (!name) {
    // expression('') 找不到对应的表情，会直接忽略，需要手动重置
    const manager = model.value.internalModel.motionManager.expressionManager
    if (!manager) return
    manager.resetExpression()
    // 同时记下当前没有表情：否则之后再切到刚才那个表情时，会被当成「已经是这个表情」而忽略
    manager.currentExpression = manager.defaultExpression
    return
  }
	await model.value.expression(name)
}

/**
 * 读取常驻表情的 exp3.json，得到每帧需要叠加的参数。找不到或读取失败的表情会被跳过
 */
async function loadPersistentExpressions(names: string[] = []) {
  if (!model.value) return
  const loadId = ++persistentLoadId
  const { settings, motionManager } = model.value.internalModel
  const definitions = motionManager.expressionManager?.definitions ?? []
  const files = names
    .map((name) => definitions.find((def) => def.Name === name)?.File)
    .filter((file): file is string => !!file)

  const results = await Promise.all(files.map(async (file) => {
    try {
      const response = await fetch(settings.resolveURL(file))
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const json = await response.json()
      return (json.Parameters ?? []) as ExpressionParameter[]
    }
    catch (error) {
      console.warn('常驻表情加载失败', file, error)
      return []
    }
  }))

  if (loadId !== persistentLoadId) return
  persistentParameters = results.flat()
}

/**
 * 在模型更新前叠加常驻表情的参数。每帧更新结束后库会把参数还原成动作计算后的值，
 * 所以这里每帧重新叠加一次，不会越加越多
 */
function applyPersistentExpressions() {
  if (!model.value) return
  const coreModel = model.value.internalModel.coreModel as CubismModel
  for (const { Id, Value, Blend } of persistentParameters) {
    if (Blend === 'Multiply') coreModel.multiplyParameterValueById(Id, Value)
    else if (Blend === 'Overwrite') coreModel.setParameterValueById(Id, Value)
    else coreModel.addParameterValueById(Id, Value)
  }
}

/**
 * 处理模型 "hit" 事件：根据命中的碰撞区域名称，
 * 在 model.json 的 HitAreas 配置中找到对应的动作组并播放
 */
function handleHit(hitAreaNames: string[]) {
  if (!model.value || hitAreaNames.length === 0 || !live2dStore.useHit) return

  const hitAreas = live2dStore.availableHitAreas.filter((a) => hitAreaNames.includes(a.name) && a.motion && live2dStore.motionMaps.get(a.motion)?.length)
  if (hitAreas.length === 0) return

  const randomIndex = randInt(0, hitAreas.length - 1)
  live2dStore.playMotion(hitAreas[randomIndex]!.motion!)
}

/**
 * 鼠标拖拽：按下模型时记录偏移，移动时更新位置并写入 live2dStore
 */
function onPointerDown(event: PIXI.InteractionEvent) {
  if (!model.value || !app.value) return
  if (!live2dStore.useDrag) return
  if (!model.value.getBounds().contains(event.data.global.x, event.data.global.y)) return

  dragging.value = true
  dragOffset.value = {
    x: event.data.global.x - model.value.position.x,
    y: event.data.global.y - model.value.position.y,
  }
}

function onPointerMove(event: PIXI.InteractionEvent) {
  if (!model.value || !app.value) return

  // 记录最新鼠标位置，是否跟随由每帧的 onTick 统一判断
  pointer.value = { x: event.data.global.x, y: event.data.global.y }
  moveCursorTimestamp.value = Date.now()

  if (!dragging.value) return

  // 坐标取整到像素：高分屏下鼠标坐标带小数，否则设置中的坐标会显示成 812.6666870117188 这样的值
  const newX = Math.round(event.data.global.x - dragOffset.value.x)
  const newY = Math.round(event.data.global.y - dragOffset.value.y)

  model.value.position.set(newX, newY)
  queueTransformSave({ position: { x: newX, y: newY } })
}

function onPointerUp() {
  if (dragging.value) saveTransform()
  dragging.value = false
}

/**
 * 鼠标滚轮缩放模型，仅在鼠标位于模型范围内时生效，缩放结果写入 live2dStore 以便持久化
 */
function onWheel(event: WheelEvent) {
  if (!model.value) return
  if (!live2dStore.useScroll) return
  if (!model.value.getBounds().contains(event.offsetX, event.offsetY)) return

  event.preventDefault()
  const delta = event.deltaY > 0 ? -live2dStore.scrollScaleStep : live2dStore.scrollScaleStep
  // 去掉反复加减步长累积的浮点误差（如 0.3 连续放大 5 次得到 0.35000000000000003），
  // 保留 4 位小数，不影响更小的步长
  const next = Math.round(((pendingTransform.scale ?? live2dStore.scale) + delta) * 10000) / 10000
  const scale = Math.min(Math.max(next, live2dStore.minScale), live2dStore.maxScale)
  model.value.scale.set(baseScale.value * scale)
  queueTransformSave({ scale })
}

/**
 * 每帧执行
 */
function onTick() {
  if (!app.value || !model.value) return

  const internalModel = model.value.internalModel as InternalModel
  const { state: motionState, groups: motionGroups } = model.value.internalModel.motionManager
  // 空闲动作不算在内：播放空闲动作时仍允许视线跟随
  const isNonIdleMotionPlaying = motionState.currentPriority !== MotionPriority.NONE
    && motionState.currentGroup !== motionGroups.idle

  // 视线跟随：当前没有非空闲动作播放且开启该功能时，眼球跟随鼠标 / 自动扫视
  if (live2dStore.useFocus && !isNonIdleMotionPlaying) {
    const { width: viewW, height: viewH } = app.value.renderer
    const sensitivity = live2dStore.eyeFocusSensitivity
    const nx = clamp((pointer.value.x - model.value.position.x) * sensitivity / viewW, -1, 1)
    const ny = clamp(-(pointer.value.y - model.value.position.y) * sensitivity / viewH, -1, 1)

    if (Date.now() - moveCursorTimestamp.value > live2dStore.eyeFocusTimeout) {
      eyeFocus.idleUpdate(internalModel, Date.now())
    }
    else {
      eyeFocus.mouseMoveUpdate(internalModel, [nx, ny])
    }
  }
  else {
    eyeFocus.resetFocus(internalModel)
  }

  // 口型同步：开启该功能且播放音频时，根据实时音量驱动嘴部张合
  if (live2dStore.useLipSync) {
    const coreModel = internalModel.coreModel as CubismModel
    const mouthOpenY = audioStore.isPlaying ? clamp(audioStore.volume * live2dStore.lipSyncGain, 0, 1) : 0
    coreModel.setParameterValueById('ParamMouthOpenY', mouthOpenY)
  }
}

/**
 * 渲染完成后，读取鼠标所在位置的画布像素，判断鼠标是否位于模型的不透明区域上。
 * 必须在同一帧渲染之后立即读取，否则（未开启 preserveDrawingBuffer 时）缓冲区内容已失效
 */
function sampleModelHit() {
  // 拖拽时窗口一直响应鼠标（按下鼠标期间不穿透），用不到取样结果；
  // 而读取像素要等 GPU 画完这一帧，拖拽复杂的模型时每次取样都会让画面卡一下
  if (dragging.value) return
  if (!app.value || !model.value || !desktopCursor.value) {
    modelHit = false
    return
  }

  const now = performance.now()
  if (now - lastHitSampleAt < HIT_SAMPLE_INTERVAL) return
  lastHitSampleAt = now

  const { x, y } = desktopCursor.value
  if (!model.value.getBounds().contains(x, y)) {
    modelHit = false
    return
  }

  const renderer = app.value.renderer as PIXI.Renderer
  const gl = renderer.gl
  const resolution = renderer.resolution
  // WebGL 的像素坐标原点在左下角
  const px = Math.floor(x * resolution)
  const py = Math.floor(renderer.view.height - y * resolution - 1)

  renderer.framebuffer.bind()
  gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, hitPixel)
  modelHit = hitPixel[3]! > HIT_ALPHA_THRESHOLD
}

/**
 * 监听窗口尺寸变化，重新设置渲染器尺寸并重新适配模型
 */
function onResize() {
  if (!app.value || !containerRef.value) return
  const { clientWidth, clientHeight } = containerRef.value
  app.value.renderer.resize(clientWidth, clientHeight)
  fitModelToCanvas()
}

/**
 * 卸载当前模型：解绑事件、从舞台移除并销毁
 */
function unloadModel() {
  if (!model.value) return
  cancelTransformSave()

  model.value.off('hit', handleHit)
  model.value.internalModel.off('beforeModelUpdate', applyPersistentExpressions)
  persistentParameters = []
  persistentLoadId++
  model.value.internalModel.motionManager.off('motionStart')
  model.value.internalModel.motionManager.off('motionFinish')

  app.value?.stage.removeChild(model.value as unknown as PIXI.Container)
  model.value.destroy({ children: true, texture: true, baseTexture: true })
  model.value = null
}

/**
 * 加载指定模型：卸载旧模型（如有），加载新模型并完成初始化
 */
async function loadModel(url: string) {
  if (!app.value) return

  unloadModel()

  model.value = await Live2DModel.from(url, { autoInteract: false })
  atomicMotion.attach(model.value.internalModel as Cubism4InternalModel)

  // 先读取常驻表情再显示模型，避免模型刚出现时闪现水印等本该隐藏的部件
  await loadPersistentExpressions(live2dStore.currentModel?.persistentExpressions)
  model.value.internalModel.on('beforeModelUpdate', applyPersistentExpressions)

  model.value.anchor.set(0.5, 0.5)
  app.value.stage.addChild(model.value as unknown as PIXI.Container)

  fitModelToCanvas()
  syncModelMeta()

  const motionManager = model.value.internalModel.motionManager

  // 绑定交互事件
  model.value.interactive = true
  model.value.buttonMode = true
  model.value.on('hit', handleHit)

  motionManager.on('motionStart', (group, index) => {
    fadingMotion = null
    localCurrentMotion.value = { group, index }
  })

  motionManager.on('motionFinish', () => {
    fadingMotion = null
    live2dStore.currentMotion = localCurrentMotion.value = { group: motionManager.groups.idle, index: 0 }
  })

  live2dStore.playExpression(live2dStore.defaultExpression.name)
}

onMounted(async () => {
  const container = containerRef.value
  if (!container) return

  // 创建透明背景的 PIXI 应用，作为桌面宠物的渲染画布
  app.value = new PIXI.Application({
    width: container.clientWidth,
    height: container.clientHeight,
    backgroundAlpha: 0,
    antialias: true,
    autoDensity: true,
    resolution: sceneStore.resolution,
  })
  app.value.view.setAttribute(PASSTHROUGH_ATTR, '')
  container.appendChild(app.value.view as HTMLCanvasElement)

  // 先绑定舞台级交互事件，再加载模型：模型加载出错时，拖拽、缩放、鼠标穿透判断仍然可用
  app.value.stage.interactive = true
  app.value.stage.hitArea = app.value.screen
  app.value.stage.on('pointerdown', onPointerDown)
  app.value.stage.on('pointermove', onPointerMove)
  app.value.stage.on('pointerup', onPointerUp)
  app.value.stage.on('pointerupoutside', onPointerUp)
  app.value.stage.on('pointertap', (event: PIXI.InteractionEvent) => {
    model.value?.tap(event.data.global.x, event.data.global.y)
  })

  app.value.view.addEventListener?.('wheel', onWheel as EventListener, { passive: false })
  window.addEventListener('resize', onResize)

  applyMaxFPS()
  app.value.ticker.add(onTick)

  // 桌面窗口中：在渲染（LOW 优先级）之后采样模型像素，用于鼠标穿透判断
  if (isTauri) {
    app.value.ticker.add(sampleModelHit, undefined, PIXI.UPDATE_PRIORITY.UTILITY)
    // 模型隐藏时画布上仍有它的像素，不能算命中：点击要落到下方的程序上
    setModelHitTester(() => sceneStore.modelVisible && modelHit)
  }

  // 加载 Live2D 模型
  try {
    await loadModel(live2dStore.currentModel?.url ?? defaultModels[0]!.url)
  }
  catch (error) {
    console.error('Live2D 模型加载失败', error)
  }
})

// 全局鼠标移动时，同步到视线跟随使用的 pointer
watch(desktopCursor, (position) => {
  if (!position) return
  pointer.value = position
  moveCursorTimestamp.value = Date.now()
})

// live2dStore 中的缩放/位置发生变化时（例如用户在设置面板中调整），同步到模型
watch(() => live2dStore.scale, applyTransform)
watch(() => live2dStore.position, applyTransform, { deep: true })

// sceneStore 中的渲染分辨率发生变化时，更新渲染器分辨率并重新适配画布尺寸
watch(() => sceneStore.resolution, (resolution) => {
  if (!app.value || !containerRef.value) return
  app.value.renderer.resolution = resolution
  onResize()
})

// sceneStore 中的最大帧率发生变化时，同步到 ticker
watch(() => sceneStore.maxFPS, applyMaxFPS)

// 隐藏、重新显示模型（画面由模板中的 class 控制）。正在拖拽时隐藏，就停在当前位置
watch(() => sceneStore.modelVisible, (visible) => {
  applyMaxFPS()
  if (!visible) onPointerUp()
})

// 动作自带的声音（model3.json 中动作的 Sound）由库的 SoundManager 播放，库默认固定为 50% 音量，
// 这里让它跟随设置中的动作音量。赋值时库会限制在 0~1 之间，并同时调整正在播放的声音
watch(() => sceneStore.motionVolume, (volume) => {
  SoundManager.volume = volume
}, { immediate: true })

// live2dStore 中的 currentModel 发生变化时，自动卸载旧模型并加载新模型
watch(
  () => live2dStore.currentModel?.url,
  (url) => {
    if (url) loadModel(url).catch((error) => console.error('Live2D 模型加载失败', error))
  },
)

// 在设置中修改了当前模型的常驻表情时，重新读取（切换模型时由 loadModel 负责读取）
watch(
  () => live2dStore.currentModel?.persistentExpressions,
  (names) => loadPersistentExpressions(names),
  { deep: true },
)

// live2dStore 中指定了新的动作 / 表情时，驱动模型播放
watch(
  () => live2dStore.currentMotion,
  (motion) => playMotion(motion.group, motion.index, MotionPriority.FORCE),
)

// 停止指定的动作（正在播放或正在加载的是它时）：
// - 正在播放：让它渐出（与开始新动作时旧动作的渐出一样，不会跳变），播完后照常回到待机动作（见 motionFinish）。
//   不能直接换成待机动作：有的模型没有待机动作。渐出期间可以开始新的动作（见 isPlayingNonIdleMotion）
// - 还在加载：取消预约，加载完也不会开始
watch(
  () => live2dStore.motionStop,
  (motion) => {
    if (!motion || !model.value) return
    const motionManager = model.value.internalModel.motionManager as Cubism4MotionManager
    const { state } = motionManager
    if (state.reservePriority !== MotionPriority.NONE && state.reservedGroup === motion.group && state.reservedIndex === motion.index) {
      state.setReserved(undefined, undefined, MotionPriority.NONE)
    }
    if (state.currentPriority !== MotionPriority.NONE && state.currentGroup === motion.group && state.currentIndex === motion.index) {
      for (const entry of motionManager.queueManager._motions) entry?.setFadeOut(entry._motion.getFadeOutTime())
      fadingMotion = { group: motion.group, index: motion.index }
    }
  },
)

watch(
  () => live2dStore.currentExpression,
  (expression) => playExpression(expression.name),
)

// 原子动作的播放与停止同步处理：同一时刻先后发出的请求（如停止后马上又播放）按发出的顺序执行
watch(
  () => live2dStore.currentAtomicMotion,
  (motion) => {
    if (motion) atomicMotion.play(motion.name, motion)
  },
  { flush: 'sync' },
)

watch(
  () => live2dStore.atomicMotionStop,
  (request) => {
    if (request) atomicMotion.stop(request.name)
  },
  { flush: 'sync' },
)

onBeforeUnmount(() => {
  window.removeEventListener('resize', onResize)
  app.value?.view.removeEventListener?.('wheel', onWheel as EventListener)
  app.value?.ticker.remove(onTick)
  app.value?.ticker.remove(sampleModelHit)
  setModelHitTester(null)

  unloadModel()
  app.value?.destroy(true, { children: true, texture: true, baseTexture: true })
  app.value = null
})
</script>

<template>
  <div ref="containerRef" class="live2d-container" :class="{ hidden: !sceneStore.modelVisible }" data-passthrough></div>
</template>

<style scoped>
.live2d-container {
  width: 100%;
  height: 100%;
  overflow: hidden;
}

/* 不能用 display: none：隐藏期间窗口大小变化时，要按容器的尺寸重新适配模型 */
.live2d-container.hidden {
  visibility: hidden;
}

.live2d-container :deep(canvas) {
  display: block;
  width: 100%;
  height: 100%;
}
</style>
