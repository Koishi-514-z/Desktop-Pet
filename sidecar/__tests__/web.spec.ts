// @vitest-environment node
import type { SearchSettings } from '@/web/types'
import { describe, expect, it, vi } from 'vitest'
import { createLocalWebHost, extractPage } from '../web'

// Agent 进程中直接实现的网页能力：用 Node.js 的 fetch 调用搜索服务、读取网页（这里换成按网址返回预设响应的 fetch）

type Route = () => Response

function fakeFetch(routes: Record<string, Route>) {
  return vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url) => {
    const route = routes[url]
    if (!route) throw new Error(`未预设的请求：${url}`)
    return route()
  })
}

const settings = (patch: Partial<SearchSettings>): SearchSettings => ({ provider: 'none', tavilyKey: '', braveKey: '', searxngUrl: '', ...patch })

describe('网页搜索', () => {
  it('用界面发来的设置直接调用搜索服务', async () => {
    const fetch = fakeFetch({
      'https://api.tavily.com/search': () => Response.json({ results: [{ title: '杭州天气', url: 'https://weather.example.com', content: '小雨' }], answer: '明天小雨' }),
    })
    const host = createLocalWebHost({ canSearch: true, search: settings({ provider: 'tavily', tavilyKey: 'tvly-key' }) }, { fetch })

    expect(host.canSearch?.()).toBe(true)
    const response = await host.search!('杭州天气', { limit: 3 })
    expect(response).toEqual({ results: [{ title: '杭州天气', url: 'https://weather.example.com', snippet: '小雨' }], answer: '明天小雨' })
    const init = fetch.mock.calls[0]![1]
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tvly-key')
    expect(JSON.parse(String(init.body))).toMatchObject({ query: '杭州天气', max_results: 3 })
  })

  it('没有配置搜索服务时如实告知；界面没有发来设置时（旧的界面）仍由界面搜索', async () => {
    const none = createLocalWebHost({ canSearch: false, search: settings({}) }, { fetch: fakeFetch({}) })
    expect(none.canSearch?.()).toBe(false)
    await expect(none.search!('天气')).rejects.toThrow('还没有配置网页搜索服务')

    expect(createLocalWebHost({ canSearch: true })).toEqual({})
  })
})

describe('读取网页', () => {
  const paragraph = '这是一段足够长的正文内容，用来模拟真实网页中的文章段落。'.repeat(8)
  const article = `<html><head><title>示例文章 - 示例网站</title></head><body>
    <nav>首页 | 新闻 | 关于</nav>
    <article><h1>示例文章</h1><p>${paragraph}</p></article>
    <script>alert('x')</script></body></html>`
  // 提取正文的方法由 Agent 进程提供（需要 DOM，见 src/web/__tests__/reader.spec.ts）；这里只去掉标签
  const extract = vi.fn<(html: string, url: string) => { title: string, text: string }>((html) => ({ title: '示例文章', text: html.replace(/<script>.*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() }))

  it('没有提取正文的方法时不在这里读取（仍由界面完成）', () => {
    expect(createLocalWebHost({ canSearch: true }, { fetch: fakeFetch({}) }).fetchPage).toBeUndefined()
  })

  it('逐跳跟随重定向并重新校验网址，用提供的方法提取正文', async () => {
    const fetch = fakeFetch({
      'https://example.com/old': () => new Response(null, { status: 301, headers: { Location: '/post' } }),
      'https://example.com/post': () => new Response(article, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
      'https://example.com/go': () => new Response(null, { status: 302, headers: { Location: 'http://192.168.1.1/admin' } }),
    })
    const host = createLocalWebHost({ canSearch: true }, { fetch, extract })

    const page = await host.fetchPage!('https://example.com/old', { maxChars: 50 })
    expect(page).toMatchObject({ url: 'https://example.com/post', truncated: true })
    expect(page.text).toContain('足够长的正文内容')
    expect(extract).toHaveBeenCalledWith(article, 'https://example.com/post')
    // 不让 fetch 自动跟随重定向
    expect(fetch.mock.calls.every(([, init]) => init.redirect === 'manual')).toBe(true)

    await expect(host.fetchPage!('https://example.com/go')).rejects.toThrow('局域网')
    await expect(host.fetchPage!('http://localhost:8080/')).rejects.toThrow('本机')
  })
})

describe('在 Agent 进程中提取正文（linkedom）', () => {
  it('提取文章正文，去掉导航与脚本，保留网页标题', async () => {
    const paragraph = '这是一段足够长的正文内容，用来模拟真实网页中的文章段落。'.repeat(8)
    const html = `<html><head><title>示例文章 - 示例网站</title></head><body>
      <nav>首页 | 新闻 | 关于</nav>
      <article><h1>示例文章</h1><p>${paragraph}</p><p>${paragraph}</p><pre>  缩进的代码</pre></article>
      <script>alert('x')</script><footer>版权所有</footer></body></html>`
    const host = createLocalWebHost({ canSearch: true }, {
      fetch: fakeFetch({ 'https://example.com/post': () => new Response(html, { headers: { 'Content-Type': 'text/html' } }) }),
      extract: extractPage,
    })

    const page = await host.fetchPage!('https://example.com/post')
    expect(page.title).toBe('示例文章 - 示例网站')
    expect(page.text).toContain('足够长的正文内容')
    expect(page.text).toContain('  缩进的代码')
    expect(page.text).not.toContain('首页 | 新闻')
    expect(page.text).not.toContain('alert')
  })

  it('正文太短时退化为整个页面的文字；表格的单元格用「|」分隔', () => {
    const page = extractPage('<html><head><title>短页面</title></head><body><nav>导航</nav><table><tr><td>名称</td><td>价格</td></tr></table><div>只有一句话</div></body></html>', 'https://example.com')
    expect(page).toEqual({ title: '短页面', text: '名称 | 价格\n只有一句话' })
  })
})
