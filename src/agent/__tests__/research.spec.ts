import type { ToolExecutionOptions } from 'ai'
import type { WebHost } from '@/agent/host'
import type { ResearchOptions, ResearchResult } from '@/research/run'
import type { StoredReport } from '@/research/store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 研究本身（搜索、阅读、撰写）在 research/run 的测试中检查，这里换成固定的结果
const research = vi.hoisted(() => ({
  options: null as ResearchOptions | null,
  result: null as ResearchResult | null,
}))
vi.mock('@/research/run', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/research/run')>(),
  runResearch: async (options: ResearchOptions) => {
    research.options = options
    options.onStatus?.('深度研究：撰写研究报告…')
    return research.result!
  },
}))

import { createFakeHost } from '@/agent/__tests__/fake-host'
import { filesSkill } from '@/agent/skills/files'
import { officeSkill } from '@/agent/skills/office'
import { researchSkill } from '@/agent/skills/research'

// 宿主中的搜索服务与保存的报告
const state = { canSearch: true, reports: [] as StoredReport[] }
const webSearch = vi.fn<WebHost['search']>(async () => ({ results: [] }))
const fetchPage = vi.fn<WebHost['fetchPage']>(async (url) => ({ url, title: '', text: '', truncated: false, totalChars: 0 }))

const host = createFakeHost({
  web: { canSearch: () => state.canSearch, search: webSearch, fetchPage },
  research: {
    saveReport: async (report) => {
      const stored = { ...report, id: `rpt_${state.reports.length + 1}`, createdAt: Date.now() }
      state.reports.unshift(stored)
      return stored
    },
    loadReport: async (id) => (id ? state.reports.find((report) => report.id === id) : state.reports[0]),
  },
})

const MARKDOWN = '# 开源 TTS 调研\n## 摘要\n- Fish Speech 只需要 10～30 秒的参考音频[S1][S2]。\n## 参考来源\n- [S1] Fish Speech（github.com/fishaudio）\n  https://github.com/fishaudio/fish-speech'

function result(): ResearchResult {
  return {
    title: '开源 TTS 调研',
    plan: { title: '开源 TTS 调研', questions: ['有哪些'], queries: [] },
    markdown: MARKDOWN,
    summary: '- Fish Speech 只需要 10～30 秒的参考音频[S1][S2]。',
    sources: [],
    unanswered: ['部署成本'],
    stats: {
      searches: 6, queries: [], pagesRead: 12, sites: 9, rounds: 14,
      findings: { verified: 8, single: 3, conflict: 1 },
      verification: { verified: true, droppedEvidence: 1, droppedFindings: 0 },
      citations: { removed: 0, uncited: 0 },
    },
  }
}

function run(name: keyof typeof researchSkill.tools, input: Record<string, unknown>, context: Record<string, unknown> = {}) {
  const options = { toolCallId: 'call', messages: [], experimental_context: { model: { id: 'chat-model' }, visionModel: {}, host, setStatus: () => {}, ...context } } as unknown as ToolExecutionOptions
  return researchSkill.tools[name]!.execute!(input as never, options) as Promise<Record<string, unknown>>
}

beforeEach(() => {
  state.canSearch = true
  state.reports = []
  research.options = null
  research.result = result()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('深度研究技能', () => {
  it('没有配置搜索服务时说明怎么配置', async () => {
    state.canSearch = false
    await expect(run('deep_research', { topic: '开源 TTS 技术路线' })).rejects.toThrow('请在 设置 → 工具 中选择搜索服务')
  })

  it('用对话模型研究，进度显示在界面上；报告以卡片完整展示，返回可靠性统计与没有答案的问题', async () => {
    const statuses: string[] = []
    const output = await run('deep_research', { topic: '开源 TTS 技术路线', focus: ['中文支持'], depth: 'deep' }, { setStatus: (status: string) => statuses.push(status) })

    expect(research.options).toMatchObject({ topic: '开源 TTS 技术路线', focus: ['中文支持'], depth: 'deep', model: { id: 'chat-model' } })
    expect(statuses).toEqual(['深度研究：撰写研究报告…'])
    expect(output).toMatchObject({
      title: '开源 TTS 调研',
      reliability: { findings: { verified: 8, single: 3, conflict: 1 }, pagesRead: 12, sites: 9, verifiedQuotes: true },
      unanswered: ['部署成本'],
      display: { title: '研究报告：开源 TTS 调研', content: MARKDOWN },
    })
    expect(output.reportId).toBe('rpt_1')
    expect(state.reports[0]).toMatchObject({ title: '开源 TTS 调研', topic: '开源 TTS 技术路线', markdown: MARKDOWN })

    // 搜索与阅读网页由宿主完成
    const signal = new AbortController().signal
    await research.options!.search('fish speech', signal)
    expect(webSearch).toHaveBeenCalledWith('fish speech', { limit: expect.any(Number), signal })
    await research.options!.fetchPage('https://example.com', signal)
    expect(fetchPage).toHaveBeenCalledWith('https://example.com', { maxChars: expect.any(Number), signal })
  })

  it('要求保存时复用 write_file 保存为 Markdown；之后可以按 reportId 另存为 PDF（复用 create_pdf）', async () => {
    const write = vi.spyOn(filesSkill.tools.write_file!, 'execute').mockResolvedValue({ written: true, path: 'C:\\Users\\me\\Desktop\\TTS.md', display: { title: '新建文件', content: '…' } })
    const output = await run('deep_research', { topic: '开源 TTS 技术路线', saveTo: '桌面/TTS.md' })
    expect(write).toHaveBeenCalledWith({ path: '桌面/TTS.md', content: MARKDOWN, reason: '保存研究报告「开源 TTS 调研」' }, expect.anything())
    expect(output.saved).toEqual({ written: true, path: 'C:\\Users\\me\\Desktop\\TTS.md' })

    const print = vi.spyOn(officeSkill.tools.create_pdf!, 'execute').mockResolvedValue({ created: true })
    await expect(run('save_research_report', { reportId: output.reportId, path: '桌面/TTS.pdf', reason: '另存为 PDF' })).resolves.toEqual({ created: true })
    const input = print.mock.calls[0]![0] as { path: string, html: string }
    expect(input.path).toBe('桌面/TTS.pdf')
    expect(input.html).toContain('<title>开源 TTS 调研</title>')
    expect(input.html).toContain('<a class="cite" href="#S1">S1</a>')
  })

  it('省略 reportId 时保存最近的一份；保存为 HTML；不支持的格式说明怎么得到 Word 文档', async () => {
    await run('deep_research', { topic: '开源 TTS 技术路线' })
    const write = vi.spyOn(filesSkill.tools.write_file!, 'execute').mockResolvedValue({ written: true })
    await run('save_research_report', { path: '桌面/TTS.html', reason: '保存', overwrite: true })
    expect(write.mock.calls[0]![0]).toMatchObject({ path: '桌面/TTS.html', overwrite: true, content: expect.stringContaining('<!DOCTYPE html>') })

    await expect(run('save_research_report', { path: '桌面/TTS.docx', reason: '保存' })).rejects.toThrow('先保存为 .html，再用「Office 文档」技能让 Word 打开这个 HTML 另存为 .docx')
    await expect(run('save_research_report', { reportId: 'rpt_missing', path: '桌面/a.md', reason: '保存' })).rejects.toThrow('找不到报告 rpt_missing')
  })

  it('保存失败（如用户拒绝）不影响返回报告', async () => {
    vi.spyOn(officeSkill.tools.create_pdf!, 'execute').mockRejectedValue(new Error('本机没有找到 Microsoft Edge 或 Google Chrome'))
    const output = await run('deep_research', { topic: '开源 TTS 技术路线', saveTo: '桌面/TTS.pdf' })
    expect(output.saved).toEqual({ saved: false, error: '本机没有找到 Microsoft Edge 或 Google Chrome' })
    expect(output.display).toMatchObject({ content: MARKDOWN })
  })
})
