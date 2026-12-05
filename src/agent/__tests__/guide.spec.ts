import type { ToolExecutionOptions } from 'ai'
import type { PermissionRequest } from '@/agent/types'
import type { WindowInspection } from '@/utils/screen'
import { MockLanguageModelV3 } from 'ai/test'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 桌面端（截图、界面元素、文字识别）、画编号与桌宠窗口的位置换成模拟的
const desktop = vi.hoisted(() => ({
  inspection: null as WindowInspection | null,
  geometry: { x: 0, y: 0, scale: 1.25 } as { x: number, y: number, scale: number } | null,
  regions: [] as unknown[],
  drawn: [] as unknown[],
  cropped: [] as unknown[],
}))

vi.mock('@/utils/screen', () => ({
  getTargetWindow: async () => ({ id: 7, title: '设置', appName: 'SystemSettings', x: 1000, y: 200, width: 1600, height: 1000 }),
  inspectWindow: async () => desktop.inspection,
}))
vi.mock('@/utils/images', () => ({ addImage: async () => ({ id: 'img_1', width: 1600, height: 1000 }) }))
vi.mock('@/guide/canvas', () => ({
  drawMarks: async (...args: unknown[]) => {
    desktop.drawn.push(args)
    return 'data:image/jpeg;base64,TUFSSw=='
  },
  cropImage: async (...args: unknown[]) => {
    desktop.cropped.push(args)
    return 'data:image/jpeg;base64,Q1JPUA=='
  },
}))
vi.mock('@/composables/desktop', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/composables/desktop')>(),
  pageGeometry: async () => desktop.geometry,
  setPassthroughRegions: (regions: unknown[]) => {
    desktop.regions = regions
  },
}))

import { guideSkill } from '@/agent/skills/guide'
import { GUIDE_DURATION, useGuideStore } from '@/stores/guide'
import { useSceneStore } from '@/stores/scene'

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

function visionModel(...answers: string[]) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({ content: [{ type: 'text', text: answers.shift() ?? '' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
  })
}

function inspection(patch: Partial<WindowInspection> = {}): WindowInspection {
  return {
    image: 'data:image/png;base64,U0NSRUVO',
    x: 1000,
    y: 200,
    width: 1600,
    height: 1000,
    elements: [{ name: '应用', kind: '列表项', x: 1020, y: 400, width: 200, height: 40, enabled: true }],
    texts: [{ text: '启动', x: 1400, y: 500, width: 60, height: 24 }],
    ...patch,
  }
}

function run(name: keyof typeof guideSkill.tools, input: Record<string, unknown>, context: Record<string, unknown>) {
  const options = { toolCallId: 'call', messages: [], experimental_context: { model: {}, setStatus: () => {}, requestPermission: async () => true, ...context } } as unknown as ToolExecutionOptions
  return guideSkill.tools[name]!.execute!(input as never, options) as Promise<Record<string, unknown>>
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  Object.assign(desktop, { inspection: inspection(), geometry: { x: 0, y: 0, scale: 1.25 }, regions: [], drawn: [], cropped: [] })
  Object.defineProperty(window, 'innerWidth', { value: 2560, configurable: true })
  Object.defineProperty(window, 'innerHeight', { value: 1400, configurable: true })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('屏幕指引', () => {
  it('按编号把要操作的位置标在屏幕上：换算到桌宠窗口中，要操作的位置穿透鼠标', async () => {
    const model = visionModel(JSON.stringify({ steps: [{ instruction: '点击左侧的「应用」', action: 'click', mark: 1 }, { instruction: '打开「启动」', mark: 2 }] }))
    const requests: PermissionRequest[] = []
    const attached: unknown[] = []
    const output = await run('guide_on_screen', { reason: '看看设置窗口', goal: '关闭微信的开机自启' }, {
      visionModel: model,
      requestPermission: async (request: PermissionRequest) => {
        requests.push(request)
        return true
      },
      attachImages: (images: unknown[]) => attached.push(...images),
    })

    expect(requests[0]).toMatchObject({ kind: 'screen-capture', title: '在屏幕上指给你看', target: '设置（SystemSettings）' })
    expect(attached).toEqual([{ id: 'img_1', width: 1600, height: 1000 }])
    // 界面元素与文字都编号画在截图上，交给模型的是画好编号的截图
    const [, marks] = desktop.drawn[0] as [string, { name: string }[]]
    expect(marks.map((mark) => mark.name)).toEqual(['应用', '启动'])
    expect(model.doGenerateCalls[0]!.prompt.at(-1)).toMatchObject({ content: [{ type: 'file', mediaType: 'image/jpeg' }, { type: 'text' }] })

    // 屏幕坐标 / 1.25 = 页面坐标
    const guide = useGuideStore().current!
    expect(guide.steps).toEqual([
      { number: 1, instruction: '点击左侧的「应用」', action: 'click', rect: { x: 816, y: 320, width: 160, height: 32 } },
      { number: 2, instruction: '打开「启动」', action: 'click', rect: { x: 1120, y: 400, width: 48, height: 19.2 } },
    ])
    expect(desktop.regions).toEqual(guide.steps.map((step) => step.rect))
    expect(output).toMatchObject({
      allowed: true,
      shown: 2,
      steps: [
        { number: 1, instruction: '点击左侧的「应用」', action: '单击', position: '已在屏幕上标出', locatedBy: '界面元素' },
        { number: 2, position: '已在屏幕上标出', locatedBy: '文字识别' },
      ],
      display: { title: '屏幕指引', content: '1. 点击左侧的「应用」　已在屏幕上标出\n2. 打开「启动」　已在屏幕上标出' },
    })
  })

  it('没有编号的目标：模型估计位置后，裁出附近放大再精确定位一次', async () => {
    desktop.inspection = inspection({ elements: [], texts: [] })
    const model = visionModel('{"steps": [{"instruction": "点击右上角的齿轮图标", "box": [480, 480, 520, 520]}]}', '{"box": [400, 400, 600, 600]}')
    const output = await run('guide_on_screen', { reason: '看看窗口', goal: '打开设置' }, { visionModel: model })

    // 没有可以编号的位置时，直接交给模型原始的截图
    expect(desktop.drawn).toEqual([])
    expect(desktop.cropped[0]).toEqual(['data:image/png;base64,U0NSRUVO', [375, 375, 625, 625]])
    // 精确定位后的框 [475, 475, 525, 525] → 屏幕 (1760, 675, 80, 50) → 页面
    expect(useGuideStore().current!.steps[0]!.rect).toEqual({ x: 1408, y: 540, width: 64, height: 40 })
    expect(output).toMatchObject({ shown: 1, steps: [{ locatedBy: '模型估计的位置' }] })
  })

  it('目标不在桌宠所在的显示器上时不标注，说明卡片仍然列出这一步', async () => {
    desktop.geometry = { x: 3000, y: 0, scale: 1 }
    const output = await run('guide_on_screen', { reason: '看看窗口', goal: '关闭开机自启' }, { visionModel: visionModel('{"steps": [{"instruction": "点击「应用」", "mark": 1}]}') })
    expect(output).toMatchObject({ shown: 0, steps: [{ position: '不在桌宠所在的显示器上，没有标出' }] })
    expect(useGuideStore().current!.steps[0]!.rect).toBeNull()
  })

  it('用户拒绝授权时不截图', async () => {
    desktop.inspection = null
    const output = await run('guide_on_screen', { reason: '看看窗口', goal: '关闭开机自启' }, { visionModel: visionModel(), requestPermission: async () => false })
    expect(output).toMatchObject({ allowed: false })
    expect(useGuideStore().current).toBeNull()
  })

  it('目标已经完成时清除之前的标注', async () => {
    const store = useGuideStore()
    store.show({ id: 'old', goal: '…', window: '设置', steps: [{ number: 1, instruction: '旧的', action: 'click', rect: { x: 0, y: 0, width: 10, height: 10 } }], note: '', createdAt: 0 })
    const output = await run('guide_on_screen', { reason: '看看窗口', goal: '关闭开机自启', done: '点了应用、启动，关掉了开关' }, {
      visionModel: visionModel('{"steps": [], "note": "微信的开机自启已经关掉了", "done": true}'),
    })
    expect(output).toMatchObject({ shown: 0, done: true, note: '微信的开机自启已经关掉了', display: { content: '微信的开机自启已经关掉了' } })
    expect(store.current).toBeNull()
  })
})

describe('标注的显示', () => {
  const guide = (rect: { x: number, y: number, width: number, height: number }) => ({
    id: 'g', goal: '…', window: '设置', note: '', createdAt: 0,
    steps: [{ number: 1, instruction: '点击「应用」', action: 'click' as const, rect }],
  })

  it('对话面板挡住了要操作的位置时暂时收起，标注消失后重新打开', () => {
    const scene = useSceneStore()
    scene.interactiveAreaState.visible = true
    scene.interactiveAreaState.position = { x: 700, y: 200 }
    scene.chatPanelSize = { width: 760, height: 880 }
    const store = useGuideStore()

    store.show(guide({ x: 100, y: 100, width: 50, height: 30 }))
    expect(scene.interactiveAreaState.visible).toBe(true)
    store.show(guide({ x: 800, y: 300, width: 50, height: 30 }))
    expect(scene.interactiveAreaState.visible).toBe(false)
    store.dismiss()
    expect(scene.interactiveAreaState.visible).toBe(true)
    expect(desktop.regions).toEqual([])
  })

  it(`${GUIDE_DURATION / 60_000} 分钟后自动消失`, () => {
    vi.useFakeTimers()
    const store = useGuideStore()
    store.show(guide({ x: 100, y: 100, width: 50, height: 30 }))
    vi.advanceTimersByTime(GUIDE_DURATION - 1)
    expect(store.current).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(store.current).toBeNull()
  })
})
