import type { ToolExecutionOptions } from 'ai'
import type { PermissionRequest } from '@/agent/types'
import type { ScreenGuide } from '@/stores/guide'
import type { WindowInspection } from '@/utils/screen'
import { MockLanguageModelV3 } from 'ai/test'
import { beforeEach, describe, expect, it } from 'vitest'
import { createFakeHost } from '@/agent/__tests__/fake-host'
import { guideSkill } from '@/agent/skills/guide'

// 宿主换成模拟的：截图（界面元素、文字识别）、画编号、桌宠窗口的位置与显示的标注
const desktop = {
  inspection: null as WindowInspection | null,
  geometry: { x: 0, y: 0, scale: 1.25 } as { x: number, y: number, scale: number } | null,
  drawn: [] as unknown[],
  cropped: [] as unknown[],
  /** 正在显示的标注 */
  guide: null as ScreenGuide | null,
}

const host = createFakeHost({
  screen: {
    targetWindow: async () => ({ id: 7, title: '设置', appName: 'SystemSettings', x: 1000, y: 200, width: 1600, height: 1000 }),
    inspect: async () => {
      if (!desktop.inspection) throw new Error('不应截图')
      return desktop.inspection
    },
  },
  images: { add: async () => ({ id: 'img_1', width: 1600, height: 1000 }) },
  guide: {
    drawMarks: async (...args) => {
      desktop.drawn.push(args)
      return 'data:image/jpeg;base64,TUFSSw=='
    },
    crop: async (...args) => {
      desktop.cropped.push(args)
      return 'data:image/jpeg;base64,Q1JPUA=='
    },
    overlay: async () => ({ geometry: desktop.geometry, viewport: { x: 0, y: 0, width: 2560, height: 1400 } }),
    show: (guide) => { desktop.guide = guide },
    dismiss: () => { desktop.guide = null },
  },
})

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
  const options = { toolCallId: 'call', messages: [], experimental_context: { model: {}, host, setStatus: () => {}, requestPermission: async () => true, ...context } } as unknown as ToolExecutionOptions
  return guideSkill.tools[name]!.execute!(input as never, options) as Promise<Record<string, unknown>>
}

beforeEach(() => {
  Object.assign(desktop, { inspection: inspection(), geometry: { x: 0, y: 0, scale: 1.25 }, drawn: [], cropped: [], guide: null })
})

describe('屏幕指引', () => {
  it('按编号把要操作的位置标在屏幕上：换算到桌宠窗口中', async () => {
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
    expect(desktop.guide!.steps).toEqual([
      { number: 1, instruction: '点击左侧的「应用」', action: 'click', rect: { x: 816, y: 320, width: 160, height: 32 } },
      { number: 2, instruction: '打开「启动」', action: 'click', rect: { x: 1120, y: 400, width: 48, height: 19.2 } },
    ])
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
    expect(desktop.guide!.steps[0]!.rect).toEqual({ x: 1408, y: 540, width: 64, height: 40 })
    expect(output).toMatchObject({ shown: 1, steps: [{ locatedBy: '模型估计的位置' }] })
  })

  it('目标不在桌宠所在的显示器上时不标注，说明卡片仍然列出这一步', async () => {
    desktop.geometry = { x: 3000, y: 0, scale: 1 }
    const output = await run('guide_on_screen', { reason: '看看窗口', goal: '关闭开机自启' }, { visionModel: visionModel('{"steps": [{"instruction": "点击「应用」", "mark": 1}]}') })
    expect(output).toMatchObject({ shown: 0, steps: [{ position: '不在桌宠所在的显示器上，没有标出' }] })
    expect(desktop.guide!.steps[0]!.rect).toBeNull()
  })

  it('用户拒绝授权时不截图', async () => {
    desktop.inspection = null
    const output = await run('guide_on_screen', { reason: '看看窗口', goal: '关闭开机自启' }, { visionModel: visionModel(), requestPermission: async () => false })
    expect(output).toMatchObject({ allowed: false })
    expect(desktop.guide).toBeNull()
  })

  it('目标已经完成时清除之前的标注', async () => {
    desktop.guide = { id: 'old', goal: '…', window: '设置', steps: [{ number: 1, instruction: '旧的', action: 'click', rect: { x: 0, y: 0, width: 10, height: 10 } }], note: '', createdAt: 0 }
    const output = await run('guide_on_screen', { reason: '看看窗口', goal: '关闭开机自启', done: '点了应用、启动，关掉了开关' }, {
      visionModel: visionModel('{"steps": [], "note": "微信的开机自启已经关掉了", "done": true}'),
    })
    expect(output).toMatchObject({ shown: 0, done: true, note: '微信的开机自启已经关掉了', display: { content: '微信的开机自启已经关掉了' } })
    expect(desktop.guide).toBeNull()
  })
})
