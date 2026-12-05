import type { Finding, Source } from '@/research/evidence'
import { describe, expect, it } from 'vitest'
import {
  checkCitations,
  checkEvidence,
  citedIds,
  findingStatus,
  quoteInText,
  removeCitations,
  siteOf,
  supportSites,
} from '@/research/evidence'

function source(id: string, url: string, text: string): Source {
  return { id, url, title: id, site: siteOf(url), fetchedAt: 0, text, truncated: false }
}

const sources = new Map([
  ['S1', source('S1', 'https://github.com/coqui-ai/TTS', 'Coqui TTS is a library for advanced Text-to-Speech generation.\nIt supports 1100+ languages with pretrained models.')],
  ['S2', source('S2', 'https://www.example.com/blog/tts', '据官方介绍，Fish Speech 支持中文、英文、日语等多种语言，零样本克隆只需要 10～30 秒的参考音频。')],
  ['S3', source('S3', 'https://docs.example.com/models', '「Fish Speech」在 2024 年 9 月发布了 1.4 版本。')],
  ['S4', source('S4', 'https://github.com/fishaudio/fish-speech', 'Fish Speech supports zero-shot voice cloning with 10 to 30 seconds of reference audio.')],
])

describe('独立站点', () => {
  it('同一网站（含子域名）算一个来源；代码托管平台按账号区分', () => {
    expect(siteOf('https://www.example.com/a')).toBe('example.com')
    expect(siteOf('https://docs.example.com/b')).toBe('example.com')
    expect(siteOf('https://news.sina.com.cn/x')).toBe('sina.com.cn')
    expect(siteOf('https://www.bbc.co.uk/news')).toBe('bbc.co.uk')
    expect(siteOf('https://github.com/coqui-ai/TTS')).toBe('github.com/coqui-ai')
    expect(siteOf('https://github.com/fishaudio/fish-speech/issues')).toBe('github.com/fishaudio')
    expect(siteOf('https://huggingface.co/fishaudio/fish-speech-1.5')).toBe('huggingface.co/fishaudio')
    expect(siteOf('http://127.0.0.1:8080/a')).toBe('127.0.0.1')
  })
})

describe('引文核对', () => {
  it('容许空白、换行、全角半角、大小写与引号样式的差别', () => {
    expect(quoteInText('library for advanced text-to-speech generation. It supports 1100+ languages', sources.get('S1')!.text)).toBe(true)
    expect(quoteInText('Fish Speech 支持中文、英文、日语等多种语言，零样本克隆只需要 10~30 秒', sources.get('S2')!.text)).toBe(true)
    // 标点换了一个（「、」改成「，」）是真的改动，对不上
    expect(quoteInText('Fish Speech 支持中文，英文、日语等多种语言', sources.get('S2')!.text)).toBe(false)
    expect(quoteInText('"Fish Speech"在2024年9月发布了1.4版本', sources.get('S3')!.text)).toBe(true)
  })

  it('省略号隔开的几段要按顺序出现', () => {
    expect(quoteInText('Fish Speech 支持中文……零样本克隆只需要 10～30 秒', sources.get('S2')!.text)).toBe(true)
    expect(quoteInText('零样本克隆只需要 10～30 秒……Fish Speech 支持中文', sources.get('S2')!.text)).toBe(false)
  })

  it('改写、改了数字、或者省略号之间的片段太短时对不上', () => {
    expect(quoteInText('Fish Speech 支持中文、英文、日语、韩语等多种语言', sources.get('S2')!.text)).toBe(false)
    expect(quoteInText('零样本克隆只需要 5 秒的参考音频', sources.get('S2')!.text)).toBe(false)
    expect(quoteInText('Fish……音频', sources.get('S2')!.text)).toBe(false)
  })

  it('检查证据：来源要读过，引文不能太短太长，要能在原文中找到；编号大小写不敏感', () => {
    expect(checkEvidence({ sourceId: 's2', quote: '零样本克隆只需要 10～30 秒的参考音频' }, sources)).toBeUndefined()
    expect(checkEvidence({ sourceId: 'S9', quote: '零样本克隆只需要 10～30 秒的参考音频' }, sources)).toContain('没有编号为 S9 的来源')
    expect(checkEvidence({ sourceId: 'S2', quote: '支持中文' }, sources)).toContain('引文太短')
    expect(checkEvidence({ sourceId: 'S2', quote: '很'.repeat(600) }, sources)).toContain('引文太长')
    expect(checkEvidence({ sourceId: 'S2', quote: 'Fish Speech 可以克隆任何人的声音' }, sources)).toContain('在 S2 的原文中找不到这段引文')
  })
})

describe('交叉验证', () => {
  const finding = (support: string[], against: string[] = []): Finding => ({
    id: 'F1',
    claim: '…',
    support: support.map((sourceId) => ({ sourceId, quote: '…' })),
    against: against.map((sourceId) => ({ sourceId, quote: '…' })),
  })

  it('按独立网站计数：同一网站的两个页面仍是单一来源', () => {
    expect(findingStatus(finding(['S2', 'S3']), sources)).toBe('single')
    expect(supportSites(finding(['S2', 'S3']), sources)).toEqual(['example.com'])
    expect(findingStatus(finding(['S2', 'S4']), sources)).toBe('verified')
    expect(findingStatus(finding(['S2', 'S4'], ['S1']), sources)).toBe('conflict')
  })
})

describe('报告中的引用', () => {
  it('找出引用的编号，去掉对应不到来源的标注', () => {
    const markdown = 'Fish Speech 支持多种语言[S2][s4]。Coqui 支持 1100 多种语言 [S1, S9]，克隆只要十几秒[S9]。'
    expect(citedIds(markdown)).toEqual(['S2', 'S4', 'S1', 'S9'])
    expect(removeCitations(markdown, new Set(['S9']))).toBe('Fish Speech 支持多种语言[S2][S4]。Coqui 支持 1100 多种语言 [S1]，克隆只要十几秒。')
  })

  it('检查报告：对应不到证据来源的引用、没有出处的陈述；标题、表头、局限小节与「未找到」不检查', () => {
    const report = [
      '# 开源 TTS 调研',
      '## 摘要',
      '- Fish Speech 支持中文、英文、日语等多种语言[S2]',
      '- Coqui TTS 提供 1100 多种语言的预训练模型，覆盖面最广',
      '| 项目 | 语言支持情况 |',
      '| --- | --- |',
      '| Coqui TTS | 1100 多种语言的预训练模型 [S1] |',
      '| Fish Speech | 中文、英文、日语等多种语言 |',
      '## 部署成本',
      '本次检索未找到可靠资料，无法比较各个项目的部署成本。',
      '零样本克隆只需要十几秒的参考音频[S7]。',
      '## 局限',
      '只检索了公开的网页，没有实际测试各个模型的效果。',
    ].join('\n')
    const check = checkCitations(report, new Set(['S1', 'S2']))
    expect(check.unknown).toEqual(['S7'])
    expect(check.uncited).toEqual(['Coqui TTS 提供 1100 多种语言的预训练模型，覆盖面最广', '| Fish Speech | 中文、英文、日语等多种语言 |'])
    expect(check.contentLines).toBe(5)
  })
})
