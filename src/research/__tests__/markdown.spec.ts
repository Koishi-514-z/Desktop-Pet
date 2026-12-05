import { describe, expect, it } from 'vitest'
import { markdownToHtml, markdownToHtmlBody } from '@/research/markdown'

describe('报告转换为 HTML', () => {
  it('标题、段落、粗体、行内代码与引用标注', () => {
    expect(markdownToHtmlBody('# 开源 TTS\n\n**Fish Speech** 使用 `VQ-GAN` 编码[S1][S3]。')).toBe(
      '<h1>开源 TTS</h1>\n<p><strong>Fish Speech</strong> 使用 <code>VQ-GAN</code> 编码<a class="cite" href="#S1">S1</a><a class="cite" href="#S3">S3</a>。</p>',
    )
  })

  it('转义 HTML，网址与链接可以点击', () => {
    const html = markdownToHtmlBody('<script>alert(1)</script> 详见 https://example.com/a?b=1&c=2 与 [文档](https://docs.example.com)。')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a>')
    expect(html).toContain('<a href="https://docs.example.com">文档</a>。')
  })

  it('列表（含嵌套与有序列表）', () => {
    expect(markdownToHtmlBody('- 一\n  - 一点一\n- 二\n\n1. 甲\n2. 乙')).toBe(
      '<ul>\n<li>一\n<ul>\n<li>一点一\n</li></ul>\n</li>\n<li>二\n</li></ul>\n<ol>\n<li>甲\n</li>\n<li>乙\n</li></ol>',
    )
  })

  it('表格', () => {
    expect(markdownToHtmlBody('| 项目 | 语言 |\n| --- | --- |\n| Coqui | 1100+ [S1] |')).toBe(
      '<table><thead><tr><th>项目</th><th>语言</th></tr></thead><tbody><tr><td>Coqui</td><td>1100+ <a class="cite" href="#S1">S1</a></td></tr></tbody></table>',
    )
  })

  it('参考来源中的条目加上锚点，续行的网址可以点击', () => {
    const html = markdownToHtmlBody('## 参考来源\n- [S1] Coqui TTS（github.com/coqui-ai）\n  https://github.com/coqui-ai/TTS')
    expect(html).toContain('<li id="S1"><a class="cite" href="#S1">S1</a> Coqui TTS（github.com/coqui-ai）\n<br><a href="https://github.com/coqui-ai/TTS">https://github.com/coqui-ai/TTS</a>')
  })

  it('完整的文档带标题与样式', () => {
    const html = markdownToHtml('# 报告', '开源 TTS <调研>')
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('<title>开源 TTS &lt;调研&gt;</title>')
    expect(html).toContain('@page')
  })
})
