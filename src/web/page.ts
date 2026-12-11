import type { ExtractedPage } from '@/web/reader'
import { isTauri } from '@/composables/desktop'
import { httpFetch } from '@/utils/http'
import { extractArticle as extractWith } from '@/web/article'
import { createPageReader } from '@/web/reader'

export type { WebPage } from '@/web/types'
export { htmlToText } from '@/web/article'
export { checkUrl, cleanText, detectCharset, isPrivateHost } from '@/web/reader'

function parseWithDomParser(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

/** 从 HTML 中提取正文（用浏览器的 DOMParser 解析） */
export function extractArticle(html: string, url: string): ExtractedPage {
  return extractWith(html, url, parseWithDomParser)
}

/** 读取网页并提取正文：桌面应用中由 Rust 端发请求（不受跨域限制，不自动跟随重定向，每一跳都重新校验） */
export const fetchPage = createPageReader({
  fetch: (url, init) => httpFetch(url, { ...init, ...(isTauri ? { maxRedirections: 0 } : {}) } as RequestInit),
  extract: extractArticle,
})
