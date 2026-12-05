import type { NormalizedBox } from '@/guide/geometry'
import type { Mark } from '@/guide/marks'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import { normalizeBox, normalizedToScreen, screenToImage, screenToPage } from '@/guide/geometry'
import { arrowBetween, placeCallout } from '@/guide/layout'
import { buildMarks, describeMarks } from '@/guide/marks'
import { buildGuidePrompt, cropAround, parseGuidePlan, planGuide, refineBox } from '@/guide/plan'

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

/** 依次返回预设回答的识图模型 */
function visionModel(...answers: string[]) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({ content: [{ type: 'text', text: answers.shift() ?? '' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
  })
}

const WINDOW = { x: 1000, y: 200, width: 1600, height: 1000 }

describe('坐标换算', () => {
  it('截图中的相对坐标 → 屏幕坐标 → 截图中的像素 → 页面坐标', () => {
    const screen = normalizedToScreen([500, 100, 600, 150], WINDOW)
    expect(screen).toEqual({ x: 1800, y: 300, width: 160, height: 50 })
    // 截图缩小到一半
    expect(screenToImage(screen, WINDOW, { width: 800, height: 500 })).toEqual({ x: 400, y: 50, width: 80, height: 25 })
    // 桌宠窗口从 (0, 40) 开始，缩放 150%
    expect(screenToPage(screen, { x: 0, y: 40, scale: 1.5 })).toEqual({ x: 1200, y: 260 / 1.5, width: 160 / 1.5, height: 50 / 1.5 })
  })

  it('整理模型给出的框：调整顺序、限制范围，无效的不要', () => {
    expect(normalizeBox([600, 150, 500, 100])).toEqual([500, 100, 600, 150])
    expect(normalizeBox([-20, 0, 1200, 50])).toEqual([0, 0, 1000, 50])
    expect(normalizeBox([500, 100, 501, 150])).toBeNull()
    expect(normalizeBox([1, 2, 3])).toBeNull()
    expect(normalizeBox('500,100,600,150')).toBeNull()
  })
})

describe('截图中的编号', () => {
  it('界面元素与不在元素里的文字按阅读顺序编号', () => {
    const marks = buildMarks({
      elements: [
        { name: '设置', kind: '按钮', x: 1500, y: 210, width: 80, height: 30, enabled: true },
        { name: '', kind: '按钮', x: 1010, y: 212, width: 30, height: 30, enabled: true },
      ],
      texts: [
        // 「设置」按钮上的文字：已经有元素了，不再编号
        { text: '设置', x: 1510, y: 215, width: 40, height: 20 },
        { text: '开机自启', x: 1100, y: 400, width: 90, height: 22 },
        { text: '帮助', x: 1300, y: 215, width: 40, height: 20 },
      ],
    })
    expect(marks.map((mark) => [mark.id, mark.kind, mark.name, mark.source])).toEqual([
      [1, '按钮', '', 'element'],
      [2, '文字', '帮助', 'text'],
      [3, '按钮', '设置', 'element'],
      [4, '文字', '开机自启', 'text'],
    ])
    expect(describeMarks(marks)).toBe('[1] 按钮（没有文字）\n[2] 文字「帮助」\n[3] 按钮「设置」\n[4] 文字「开机自启」')
  })
})

describe('找出要操作的位置', () => {
  const marks: Mark[] = [
    { id: 1, kind: '按钮', name: '设置', rect: { x: 1500, y: 210, width: 80, height: 30 }, source: 'element' },
    { id: 2, kind: '文字', name: '开机自启', rect: { x: 1100, y: 400, width: 90, height: 22 }, source: 'text' },
  ]

  it('提示中写明窗口、目标、已经完成的步骤与编号列表', () => {
    const prompt = buildGuidePrompt({ windowName: '设置', goal: '关闭开机自启', done: '打开了设置', marks })
    expect(prompt).toContain('用户的目标：关闭开机自启')
    expect(prompt).toContain('已经完成的步骤：打开了设置')
    expect(prompt).toContain('[2] 文字「开机自启」')
    expect(buildGuidePrompt({ windowName: '游戏', goal: '打开背包', marks: [] })).toContain('要操作的位置都用 box 给出')
  })

  it('解析计划：编号要在范围内，没有编号时用框；最多 3 步；没有位置的步骤也保留', () => {
    const plan = parseGuidePlan(JSON.stringify({
      steps: [
        { instruction: '点击「设置」', action: 'click', mark: 1 },
        { instruction: '点击齿轮图标', action: 'double_click', mark: 9, box: [100, 50, 140, 90] },
        { instruction: '输入关键词', action: 'type', text: '开机', box: 'bad' },
        { instruction: '第四步', mark: 2 },
      ],
      note: '  需要管理员权限 ',
    }), marks.length)
    expect(plan).toEqual({
      steps: [
        { instruction: '点击「设置」', action: 'click', mark: 1 },
        { instruction: '点击齿轮图标', action: 'double_click', box: [100, 50, 140, 90] },
        { instruction: '输入关键词', action: 'type', text: '开机' },
      ],
      note: '需要管理员权限',
      done: false,
    })
    expect(parseGuidePlan('```json\n{"steps": [], "note": "已经关掉了", "done": true}\n```', 2)).toEqual({ steps: [], note: '已经关掉了', done: true })
    expect(parseGuidePlan('看不出来', 2)).toBeNull()
  })

  it('把标好编号的截图与提示一起交给识图模型', async () => {
    const model = visionModel('{"steps": [{"instruction": "点击「设置」", "mark": 1}]}')
    const plan = await planGuide({ model, image: 'data:image/jpeg;base64,QUJD', windowName: '设置', goal: '关闭开机自启', marks })
    expect(plan.steps).toEqual([{ instruction: '点击「设置」', action: 'click', mark: 1 }])
    const [content] = model.doGenerateCalls[0]!.prompt.filter((message) => message.role === 'user').map((message) => message.content)
    expect(content).toMatchObject([{ type: 'file', mediaType: 'image/jpeg' }, { type: 'text', text: expect.stringContaining('[1] 按钮「设置」') }])
  })

  it('回答无法解析时报错', async () => {
    await expect(planGuide({ model: visionModel('我看不清'), image: 'data:image/png;base64,QUJD', windowName: '设置', goal: '关闭开机自启', marks })).rejects.toThrow('识图模型的回答无法解析')
  })

  it('只能估计位置时，裁出附近放大后再找一次，换算回整张截图', async () => {
    expect(cropAround([480, 480, 520, 520])).toEqual([375, 375, 625, 625])
    // 靠近边缘时整体挪进截图
    expect(cropAround([0, 980, 20, 1000])).toEqual([0, 750, 250, 1000])

    const crop = vi.fn<(image: string, box: NormalizedBox) => Promise<string>>(async () => 'data:image/jpeg;base64,Q1JPUA==')
    const box = await refineBox({ model: visionModel('{"box": [400, 400, 600, 600]}'), image: 'data:image/png;base64,QUJD', box: [480, 480, 520, 520], instruction: '点击齿轮图标' }, crop)
    expect(crop).toHaveBeenCalledWith('data:image/png;base64,QUJD', [375, 375, 625, 625])
    expect(box).toEqual([475, 475, 525, 525])

    // 局部图中没有找到：保留原来的框
    expect(await refineBox({ model: visionModel('{"box": null}'), image: 'x', box: [480, 480, 520, 520], instruction: '…' }, crop)).toEqual([480, 480, 520, 520])
  })
})

describe('标注的排版', () => {
  const viewport = { width: 1920, height: 1040 }
  const card = { width: 300, height: 150 }

  it('说明卡片优先放在目标下方，放不下时依次换到右侧、左侧、上方', () => {
    expect(placeCallout({ x: 900, y: 100, width: 80, height: 30 }, card, viewport)).toEqual({ x: 790, y: 186, placement: 'below' })
    expect(placeCallout({ x: 100, y: 950, width: 80, height: 30 }, card, viewport)).toMatchObject({ placement: 'right', x: 236 })
    expect(placeCallout({ x: 1800, y: 950, width: 80, height: 30 }, card, viewport)).toMatchObject({ placement: 'left', x: 1444 })
  })

  it('箭头从卡片指向目标，停在目标框外面', () => {
    const arrow = arrowBetween({ x: 790, y: 186, width: 300, height: 150 }, { x: 900, y: 100, width: 80, height: 30 })
    expect(arrow.path).toMatch(/^M 940 186 Q /)
    // 箭头尖端在目标框下方 10 像素处
    expect(arrow.head.startsWith('940,140 ')).toBe(true)
  })
})
