import type { WebPage } from '@/web/page'
import type { WebSearchResponse } from '@/web/search'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import { runResearch } from '@/research/run'

// 模型调用的参数与结果的类型（@ai-sdk/provider 不是项目的直接依赖，从模拟模型上取）
type CallOptions = Parameters<MockLanguageModelV3['doGenerate']>[0]
type GenerateResult = Awaited<ReturnType<MockLanguageModelV3['doGenerate']>>

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

const text = (value: string, finish: 'stop' | 'length' = 'stop'): GenerateResult => ({ content: [{ type: 'text', text: value }], finishReason: { unified: finish, raw: finish }, usage, warnings: [] })
const calls = (...items: [toolName: string, input: unknown][]): GenerateResult => ({
  content: items.map(([toolName, input], index) => ({ type: 'tool-call' as const, toolCallId: `call-${Math.random()}-${index}`, toolName, input: JSON.stringify(input) })),
  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
  usage,
  warnings: [],
})

/** 依次返回预设的回复，记录每次调用的参数 */
function scriptedModel(replies: (GenerateResult | Error)[]) {
  const received: CallOptions[] = []
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      received.push(options)
      const reply = replies.shift()
      if (!reply) throw new Error('没有更多预设的回复')
      if (reply instanceof Error) throw reply
      return reply
    },
  })
  return { model, received, remaining: () => replies.length }
}

/** 一次调用中交给模型的全部文字（系统提示、消息与工具结果） */
const promptText = (options: CallOptions) => JSON.stringify(options.prompt)

const PAGES: Record<string, string> = {
  'https://github.com/fishaudio/fish-speech': 'Fish Speech supports zero-shot voice cloning with 10 to 30 seconds of reference audio. It supports English, Chinese and Japanese.',
  'https://blog.example.com/fish': '测评：Fish Speech 的零样本克隆只需要 10 到 30 秒的参考音频，效果自然。',
  'https://news.example.org/cosy': '阿里巴巴通义实验室表示，CosyVoice 2 于 2024 年 12 月发布，首包延迟低至 150 毫秒。',
  'https://github.com/FunAudioLLM/CosyVoice': 'CosyVoice 2 于 2024 年 12 月发布，支持流式合成。',
}

function webMocks() {
  const fetched: string[] = []
  const search = vi.fn<(query: string) => Promise<WebSearchResponse>>(async () => ({
    results: Object.keys(PAGES).map((url) => ({ title: url, url, snippet: '……' })),
  }))
  const fetchPage = vi.fn<(url: string) => Promise<WebPage>>(async (url) => {
    fetched.push(url)
    const page = PAGES[url]
    if (!page) throw new Error(`网页打开失败（404）：${url}`)
    return { url, title: `标题 ${url.split('/').pop()}`, text: page, truncated: false, totalChars: page.length, ...(url.includes('news') ? { publishedTime: '2024-12-12T08:00:00Z' } : {}) }
  })
  return { search, fetchPage, fetched }
}

const PLAN = text(JSON.stringify({ title: '开源 TTS 技术路线调研', questions: ['主流的开源 TTS 有哪些', '最近的进展'], queries: ['open source TTS'] }))

// 研究过程：搜索、读三个网页、记录发现（其中一条引文是编造的）、检查、结束
const INVESTIGATION = [
  calls(['web_search', { query: 'open source TTS' }]),
  calls(
    ['read_webpage', { url: 'https://github.com/fishaudio/fish-speech' }],
    ['read_webpage', { url: 'https://blog.example.com/fish' }],
    ['read_webpage', { url: 'https://news.example.org/cosy' }],
  ),
  calls(
    ['record_finding', { claim: 'Fish Speech 的零样本克隆只需要 10～30 秒的参考音频', question: 1, evidence: [
      { sourceId: 'S1', quote: 'supports zero-shot voice cloning with 10 to 30 seconds of reference audio' },
      { sourceId: 'S2', quote: 'Fish Speech 的零样本克隆只需要 10 到 30 秒的参考音频' },
    ] }],
    ['record_finding', { claim: 'Fish Speech 支持 50 种语言', question: 1, evidence: [{ sourceId: 'S1', quote: 'Fish Speech supports more than 50 languages' }] }],
    ['record_finding', { claim: 'CosyVoice 2 于 2024 年 12 月发布', question: 2, evidence: [{ sourceId: 'S3', quote: 'CosyVoice 2 于 2024 年 12 月发布' }] }],
  ),
  calls(['check_findings', {}]),
  text('研究完成'),
]

// 补充交叉验证：为只有单一来源的 F2 找到另一个网站
const FOLLOW_UP = [
  calls(['web_search', { query: 'CosyVoice 2 发布时间' }]),
  calls(['read_webpage', { url: 'https://github.com/FunAudioLLM/CosyVoice' }]),
  calls(['record_finding', { claim: 'CosyVoice 2 于 2024 年 12 月发布', question: 2, findingId: 'F2', evidence: [{ sourceId: 'S4', quote: 'CosyVoice 2 于 2024 年 12 月发布' }] }]),
  text('研究完成'),
]

const VERIFIED = text(JSON.stringify({ F1: { E1: 'supports', E2: 'supports' }, F2: { E1: 'supports', E2: 'partial: 只说明了发布时间' } }))

const GOOD_REPORT = [
  '# 开源 TTS 技术路线调研',
  '## 摘要',
  '- Fish Speech 的零样本克隆只需要 10～30 秒的参考音频[S1][S2]。',
  '- CosyVoice 2 于 2024 年 12 月发布[S3][S4]。',
  '## 主流项目',
  '| 项目 | 特点 |',
  '| --- | --- |',
  '| Fish Speech | 零样本克隆只需要 10～30 秒的参考音频 [S1][S2] |',
  '## 局限',
  '只检索了公开的网页。',
].join('\n')

describe('深度研究', () => {
  it('搜索、阅读、记录、交叉验证、核验后撰写报告；参考来源与研究说明由程序生成', async () => {
    const draft = `${GOOD_REPORT.replace('[S3][S4]', '[S3][S9]')}\n## 参考来源\n- 撰写人自己写的来源 https://fake.example.com`
    const { model, received, remaining } = scriptedModel([PLAN, ...INVESTIGATION, ...FOLLOW_UP, VERIFIED, text(draft), text(GOOD_REPORT)])
    const web = webMocks()
    const statuses: string[] = []
    const result = await runResearch({ model, topic: '目前主流的开源 TTS 技术路线', search: web.search, fetchPage: web.fetchPage, onStatus: (status) => statuses.push(status), now: new Date(2026, 10, 30) })

    expect(remaining()).toBe(0)
    // 编造的引文对不上原文，没有记录，模型看到了原因
    expect(promptText(received[4]!)).toContain('在 S1 的原文中找不到这段引文')
    // 研究结束时 F2 只有一个网站支持：补一轮交叉验证
    expect(promptText(received[6]!)).toContain('以下发现只有一个网站的资料支持')
    expect(promptText(received[6]!)).toContain('F2：CosyVoice 2 于 2024 年 12 月发布')
    // 核验结果交给撰写：只部分支持的证据
    expect(promptText(received[11]!)).toContain('（只部分支持：只说明了发布时间）')
    expect(promptText(received[11]!)).toContain('【已交叉验证：github.com/fishaudio、example.com】')
    // 报告引用了不存在的来源：要求修改
    expect(promptText(received[12]!)).toContain('以下引用标注对应不到证据来源：[S9]')

    expect(result.title).toBe('开源 TTS 技术路线调研')
    expect(result.markdown.startsWith(GOOD_REPORT)).toBe(true)
    expect(result.markdown).not.toContain('fake.example.com')
    expect(result.markdown).toContain('## 参考来源\n- [S1] 标题 fish-speech（github.com/fishaudio，读取于')
    expect(result.markdown).toContain('  https://github.com/fishaudio/fish-speech')
    expect(result.markdown).toContain('- [S3] 标题 cosy（example.org，发布于 2024-12-12，读取于')
    expect(result.markdown).toContain('- 检索：搜索 2 次（「open source TTS」「CosyVoice 2 发布时间」），阅读了 4 个网页，来自 4 个独立网站。')
    expect(result.markdown).toContain('- 发现：共 2 条，其中 2 条有两个以上的独立网站支持，0 条只有单一来源，0 条存在相反的说法。')
    expect(result.markdown).toContain('另外逐条核验了引文是否支持对应的主张，都没有发现问题。')
    expect(result.summary).toBe('- Fish Speech 的零样本克隆只需要 10～30 秒的参考音频[S1][S2]。\n- CosyVoice 2 于 2024 年 12 月发布[S3][S4]。')
    expect(result.sources.map((source) => source.id)).toEqual(['S1', 'S2', 'S3', 'S4'])
    expect(result.stats).toMatchObject({ searches: 2, pagesRead: 4, sites: 4, findings: { verified: 2, single: 0, conflict: 0 }, citations: { removed: 0, uncited: 0 } })
    expect(result.unanswered).toEqual([])
    expect(statuses).toEqual(expect.arrayContaining(['深度研究：制定研究计划…', '深度研究：补充交叉验证…', '深度研究：核验引文是否支持结论…', '深度研究：撰写研究报告…', '深度研究：检查报告的引用…']))
  })

  it('核验剔除不支持主张的引文：只剩一个网站支持的发现变回单一来源，失去全部证据的发现不写入报告', async () => {
    const verdicts = text(JSON.stringify({ F1: { E1: 'supports', E2: 'unrelated' }, F2: { E1: 'unrelated', E2: 'unrelated' } }))
    const report = '# 报告\n## 摘要\n- Fish Speech 的零样本克隆只需要 10～30 秒的参考音频[S1]（单一来源）。'
    const { model, received } = scriptedModel([PLAN, ...INVESTIGATION, ...FOLLOW_UP, verdicts, text(report)])
    const web = webMocks()
    const result = await runResearch({ model, topic: '开源 TTS', search: web.search, fetchPage: web.fetchPage })

    const writer = promptText(received.at(-1)!)
    expect(writer).toContain('【单一来源】')
    expect(writer).not.toContain('CosyVoice 2 于 2024 年 12 月发布')
    expect(result.stats.findings).toEqual({ verified: 0, single: 1, conflict: 0 })
    expect(result.stats.verification).toEqual({ verified: true, droppedEvidence: 3, droppedFindings: 1 })
    expect(result.unanswered).toEqual(['最近的进展'])
    expect(result.markdown).toContain('剔除了 3 条不支持的引文（1 条发现因此失去依据，没有写入报告）')
    expect(result.markdown).toContain('- 没有找到可靠资料的问题：最近的进展')
  })

  it('修改后仍然引用了不存在的来源：删去这些标注并在研究说明中写明；核验失败时如实说明', async () => {
    const bad = GOOD_REPORT.replace('[S3][S4]', '[S3][S8]')
    const { model } = scriptedModel([PLAN, ...INVESTIGATION, ...FOLLOW_UP, text('无法判断'), text(bad), text(bad)])
    const web = webMocks()
    const result = await runResearch({ model, topic: '开源 TTS', search: web.search, fetchPage: web.fetchPage })

    expect(result.markdown).toContain('- CosyVoice 2 于 2024 年 12 月发布[S3]。')
    expect(result.markdown).toContain('报告中有 1 处引用对应不到资料来源，已经删去')
    expect(result.markdown).toContain('没能完成「引文是否支持主张」的核验')
    expect(result.stats.verification.verified).toBe(false)
  })

  it('研究中途出错时，根据已经记下的发现撰写报告，并说明出错', async () => {
    // 出错前还没有读到 S4
    const report = GOOD_REPORT.replace('[S3][S4]', '[S3]（单一来源）')
    const { model } = scriptedModel([PLAN, ...INVESTIGATION.slice(0, 3), new Error('网络连接中断'), VERIFIED, text(report)])
    const web = webMocks()
    const result = await runResearch({ model, topic: '开源 TTS', search: web.search, fetchPage: web.fetchPage })
    expect(result.error).toBe('网络连接中断')
    expect(result.markdown).toContain('研究中途出错（网络连接中断），报告根据出错前收集的资料撰写')
  })

  it('一个网页都没有读到时不写报告，说明原因（如搜索服务出错）', async () => {
    const { model } = scriptedModel([PLAN, calls(['web_search', { query: 'TTS' }]), text('研究完成')])
    const search = vi.fn<(query: string) => Promise<WebSearchResponse>>(async () => {
      throw new Error('Tavily 拒绝了请求，请检查 API Key 是否正确')
    })
    await expect(runResearch({ model, topic: '开源 TTS', search, fetchPage: webMocks().fetchPage })).rejects.toThrow('没有读到任何网页，无法完成研究：Tavily 拒绝了请求')
  })

  it('搜索与阅读的次数有上限，读过的网页不重复计数', async () => {
    const reads = Array.from({ length: 17 }, (_, index) => ['read_webpage', { url: `https://site${index}.example.com/` }] as [string, unknown])
    const { model, received } = scriptedModel([
      PLAN,
      calls(['read_webpage', { url: 'https://github.com/fishaudio/fish-speech' }], ['read_webpage', { url: 'https://github.com/fishaudio/fish-speech' }]),
      calls(...reads),
      new Error('停止'),
    ])
    const fetchPage = vi.fn<(url: string) => Promise<WebPage>>(async (url) => ({ url, title: url, text: 'Fish Speech supports zero-shot voice cloning.', truncated: false, totalChars: 40 }))
    await expect(runResearch({ model, topic: '开源 TTS', search: webMocks().search, fetchPage })).rejects.toThrow('停止')
    // 第二次读同一个网页不再打开；第 16 个之后不再读取
    expect(fetchPage).toHaveBeenCalledTimes(16)
    expect(promptText(received.at(-1)!)).toContain('阅读的网页已经达到上限（16 个）')
  })
})
