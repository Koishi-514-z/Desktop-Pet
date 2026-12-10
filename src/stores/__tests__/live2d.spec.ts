import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultModels, EXPRESSION_REVERT_MS, mergeDefaultModels, useLive2dStore } from '@/stores/live2d'

// 测试在项目根目录下运行（jsdom 环境中 import.meta.url 不是 file:// 地址）
const PUBLIC_DIR = resolve(process.cwd(), 'public')

describe('表情', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    setActivePinia(createPinia())
    // store 中注册了 onMounted，在组件外创建时 Vue 会给出提示，这里不关心
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function setup() {
    const store = useLive2dStore()
    // 预置模型都没有设置默认表情，这里给当前模型指定一个，才能检查切回、随机换表情时跳过它
    store.updateModel(store.currentModel!.id, { defaultExpression: { name: 'expression1.exp3' } })
    store.availableExpressions = ['expression1.exp3', 'smile', 'angry'].map((name) => ({ name, fileName: `${name}.json` }))
    return store
  }

  it('切换到非默认的表情后，约半分钟自动切回默认表情', () => {
    const store = setup()
    store.playExpression('smile')
    expect(store.currentExpression.name).toBe('smile')

    vi.advanceTimersByTime(EXPRESSION_REVERT_MS - 1)
    expect(store.currentExpression.name).toBe('smile')
    vi.advanceTimersByTime(1)
    expect(store.currentExpression.name).toBe(store.defaultExpression.name)
  })

  it('期间换成别的表情时重新计时；切回默认表情后不再计时', () => {
    const store = setup()
    store.playExpression('smile')
    vi.advanceTimersByTime(EXPRESSION_REVERT_MS - 1000)
    store.playExpression('angry')
    vi.advanceTimersByTime(EXPRESSION_REVERT_MS - 1000)
    expect(store.currentExpression.name).toBe('angry')

    store.playDefaultExpression()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('随机换表情时不选默认表情和当前的表情', () => {
    const store = setup()
    store.playExpression('smile')
    for (let i = 0; i < 10; i++) {
      store.playExpression('smile')
      store.playRandomExpression()
      expect(store.currentExpression.name).toBe('angry')
    }
  })

  it('说完话后让表情再停留一会儿：重新计时切回默认表情，表情本身不变；已经是默认表情时什么也不做', () => {
    const store = setup()
    store.playExpression('smile')
    const current = store.currentExpression
    store.revertExpressionAfter(2000)
    expect(store.currentExpression).toBe(current)
    vi.advanceTimersByTime(1999)
    expect(store.currentExpression.name).toBe('smile')
    vi.advanceTimersByTime(1)
    expect(store.currentExpression.name).toBe(store.defaultExpression.name)

    store.revertExpressionAfter(2000)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('表情的时长为 0 时不自动切回（如等待回复时的思考，收到回复时再切回）', () => {
    const store = setup()
    store.playExpression('smile', 0)
    vi.advanceTimersByTime(EXPRESSION_REVERT_MS * 10)
    expect(store.currentExpression.name).toBe('smile')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('没有设置默认表情时，到时也会切回（由模型组件恢复原本的样子）', () => {
    const store = setup()
    store.currentModel!.defaultExpression = { name: '' }
    store.playExpression('smile')
    vi.advanceTimersByTime(EXPRESSION_REVERT_MS)
    expect(store.currentExpression).toEqual({ name: '' })
  })
})

describe('原子动作', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('每次播放都换成新的对象，连续播放同一个动作也能被侦听到', () => {
    const store = useLive2dStore()
    expect(store.currentAtomicMotion).toBeUndefined()

    store.playAtomicMotion('nod', { intensity: 0.5, duration: 800 })
    const first = store.currentAtomicMotion
    expect(first).toEqual({ name: 'nod', intensity: 0.5, duration: 800 })

    store.playAtomicMotion('nod')
    expect(store.currentAtomicMotion).toEqual({ name: 'nod' })
    expect(store.currentAtomicMotion).not.toBe(first)
  })

  it('停止请求同样每次换成新的对象；不指定名称表示停止全部', () => {
    const store = useLive2dStore()
    expect(store.atomicMotionStop).toBeUndefined()

    store.stopAtomicMotion('think')
    const first = store.atomicMotionStop
    expect(first).toEqual({ name: 'think' })

    store.stopAtomicMotion('think')
    expect(store.atomicMotionStop).not.toBe(first)

    store.stopAtomicMotion()
    expect(store.atomicMotionStop).toEqual({ name: undefined })
  })

  it('停止模型的动作：请求同样每次换成新的对象，由界面上的模型侦听', () => {
    const store = useLive2dStore()
    expect(store.motionStop).toBeUndefined()

    const motion = { group: 'TapBody', index: 0 }
    store.stopMotion(motion)
    const first = store.motionStop
    expect(first).toEqual(motion)
    expect(first).not.toBe(motion)

    store.stopMotion(motion)
    expect(store.motionStop).not.toBe(first)
  })
})

describe('预置模型', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('每个预置模型的模型文件与预览图都存在，id 不重复，第一个是 ATRI', () => {
    expect(defaultModels[0]!.id).toBe('atri')
    expect(new Set(defaultModels.map((model) => model.id)).size).toBe(defaultModels.length)
    for (const model of defaultModels) {
      expect(existsSync(PUBLIC_DIR + model.url), model.url).toBe(true)
      expect(existsSync(PUBLIC_DIR + model.image), model.image).toBe(true)
    }
  })

  it('保存的列表中缺少的预置模型加到末尾（同一个模型文件不重复加），已有模型的设置不变', () => {
    const [atri, nene] = defaultModels
    const stored = [
      { ...structuredClone(atri!), position: { x: 1, y: 2 } },
      // 用户自己添加的同一个模型（id 不同）
      { ...structuredClone(nene!), id: 'my-nene', name: '绫地宁宁' },
    ]
    const merged = mergeDefaultModels(stored, defaultModels)
    expect(merged.slice(0, 2)).toEqual(stored)
    expect(merged.map((model) => model.id)).toEqual(['atri', 'my-nene', ...defaultModels.slice(2).map((model) => model.id)])
    expect(mergeDefaultModels(merged, defaultModels)).toBe(merged)
  })

  it('启动时补上缺少的预置模型；恢复默认后回到预置的数据，之后的修改不会改到预置模型', () => {
    localStorage.setItem('settings/live2d/models', JSON.stringify([{ ...defaultModels[0], position: { x: 1, y: 2 } }]))
    const store = useLive2dStore()
    expect(store.models).toHaveLength(defaultModels.length)
    expect(store.models[0]!.position).toEqual({ x: 1, y: 2 })

    store.resetAllToDefault()
    expect(store.models).toEqual(defaultModels)
    store.position = { x: 3, y: 4 }
    expect(store.currentModel!.position).toEqual({ x: 3, y: 4 })
    expect(defaultModels[0]!.position).toEqual({ x: 1513, y: 676 })
  })
})

describe('情绪标签', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    setActivePinia(createPinia())
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function setup() {
    const store = useLive2dStore()
    store.availableExpressions = [
      { name: 'smile', fileName: 'smile.json', tags: ['happy'] },
      { name: 'cry', fileName: 'cry.json' },
      { name: 'Watermark Hide', fileName: 'watermark.json', tags: ['happy'] },
    ]
    store.availableMotions = [{ group: 'TapBody', index: 0, fileName: 'a.json' }]
    store.currentModel!.persistentExpressions = ['Watermark Hide']
    return store
  }

  it('按设置中打的标签播放表情，优先于模型文件中的；常驻表情不参与；没有时返回 false', () => {
    const store = setup()
    const id = store.currentModelId
    expect(store.playExpressionByTag('happy')).toBe(true)
    expect(store.currentExpression.name).toBe('smile')
    expect(store.playExpressionByTag('sad')).toBe(false)

    store.setExpressionTags(id, 'cry', ['sad', 'sobs'])
    expect(store.playExpressionByTag('sobs')).toBe(true)
    expect(store.currentExpression.name).toBe('cry')

    // 清空也算设置过：模型文件中的 happy 不再生效
    store.setExpressionTags(id, 'smile', [])
    expect(store.playExpressionByTag('happy')).toBe(false)
    // 恢复为模型文件中的
    store.setExpressionTags(id, 'smile', null)
    expect(store.playExpressionByTag('happy')).toBe(true)
  })

  it('按标签做动作；一类全部恢复为模型文件中的标签', () => {
    const store = setup()
    const id = store.currentModelId
    expect(store.playMotionByTag('laughs')).toBe(false)
    store.setMotionTags(id, { group: 'TapBody', index: 0 }, ['laughs', 'laughs'])
    expect(store.currentModel!.customTags!.motions).toEqual({ 'TapBody:0': ['laughs'] })
    expect(store.playMotionByTag('laughs')).toBe(true)
    expect(store.currentMotion).toEqual({ group: 'TapBody', index: 0 })

    store.setExpressionTags(id, 'cry', ['sad'])
    store.clearCustomTags(id, 'motions')
    expect(store.currentModel!.customTags).toEqual({ expressions: { cry: ['sad'] } })
    expect(store.playMotionByTag('laughs')).toBe(false)
  })
})

