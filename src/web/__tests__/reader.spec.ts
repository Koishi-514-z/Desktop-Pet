// @vitest-environment node
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { extractArticle } from '@/web/article'
import { createPageReader } from '@/web/reader'

// 读取网页的公共部分不依赖浏览器：Node.js 中（没有全局的 DOMParser、Node）用一个 DOM 的实现提取正文，
// 以后 Agent 进程中也可以这样读取网页（见 sidecar/web.ts）

describe('在 Node.js 中读取网页', () => {
  it('用提供的 DOM 提取正文，去掉导航与脚本', async () => {
    expect(typeof (globalThis as { Node?: unknown }).Node).toBe('undefined')
    const paragraph = '这是一段足够长的正文内容，用来模拟真实网页中的文章段落。'.repeat(8)
    const html = `<html><head><title>示例文章 - 示例网站</title></head><body>
      <nav>首页 | 新闻 | 关于</nav>
      <article><h1>示例文章</h1><p>${paragraph}</p><pre>  缩进的代码</pre></article>
      <script>alert('x')</script></body></html>`
    const read = createPageReader({
      fetch: async () => new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
      extract: (source, url) => extractArticle(source, url, (text) => new JSDOM(text).window.document),
    })

    const page = await read('https://example.com/post')
    expect(page.title).toBe('示例文章 - 示例网站')
    expect(page.text).toContain('足够长的正文内容')
    expect(page.text).toContain('  缩进的代码')
    expect(page.text).not.toContain('首页 | 新闻')
    expect(page.text).not.toContain('alert')
  })
})
