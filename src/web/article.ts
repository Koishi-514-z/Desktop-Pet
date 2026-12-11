import type { ExtractedPage } from '@/web/reader'
import { Readability } from '@mozilla/readability'
import { cleanText } from '@/web/reader'

/**
 * 从 HTML 中提取正文。不引用浏览器 API，界面与 Agent 进程共用：解析 HTML 的方法由使用的一方提供
 * （界面中用 DOMParser，见 page.ts；Agent 进程中用 linkedom，见 sidecar/web.ts）
 */

/** 用到的 DOM 接口（只列出用到的部分）：浏览器的文档与 Node.js 中的实现都满足 */
export interface HtmlNode {
  readonly nodeType: number
  readonly nodeValue: string | null
  readonly childNodes: ArrayLike<HtmlNode>
}

interface HtmlElement extends HtmlNode {
  readonly localName: string
  readonly previousElementSibling: unknown
}

export interface HtmlDocument {
  readonly title: string
  // 方法的写法：参数按双向兼容检查，浏览器的 prepend（接受任意 Node 或文字）也满足
  readonly head: { prepend(node: HtmlNode | string): void } | null
  readonly body: HtmlNode | null
  createElement: (tagName: 'base') => HtmlNode & { href: string }
  cloneNode: (deep: boolean) => unknown
  querySelectorAll: (selectors: string) => ArrayLike<{ remove: () => void }>
}

// 节点类型（不用全局的 Node：Node.js 中没有这个全局变量）
const TEXT_NODE = 3
const ELEMENT_NODE = 1

// 块级元素：前后换行
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'dd', 'details', 'div', 'dl', 'dt', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'summary', 'table', 'tr', 'ul',
])
// 不含可读文字的元素
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object'])
// 没有可读含义的字符：零宽空格（常见于标题锚点）与图标字体使用的私有区字符
const INVISIBLE_CHARS = /[​﻿-]/g
// 代码块中的空格与换行先换成这两个字符，避免整理空白时被合并，最后再换回来
const KEPT_SPACE = ''
const KEPT_NEWLINE = ''

/** 把 HTML 转成纯文本：每个块级元素占一行，表格的单元格之间用「|」分隔，代码块保持原样 */
export function htmlToText(root: HtmlNode): string {
  const parts: string[] = []
  const walk = (node: HtmlNode, pre: boolean) => {
    if (node.nodeType === TEXT_NODE) {
      const text = (node.nodeValue ?? '').replace(INVISIBLE_CHARS, '')
      parts.push(pre
        ? text.replace(/\t/g, '  ').replace(/ /g, KEPT_SPACE).replace(/\r?\n/g, KEPT_NEWLINE)
        : text.replace(/\s+/g, ' '))
      return
    }
    if (node.nodeType !== ELEMENT_NODE) return
    const element = node as HtmlElement
    const tag = element.localName
    if (SKIP_TAGS.has(tag)) return
    if (tag === 'br') {
      parts.push('\n')
      return
    }
    if ((tag === 'td' || tag === 'th') && element.previousElementSibling) parts.push(' | ')
    const block = BLOCK_TAGS.has(tag)
    if (block) parts.push('\n')
    if (tag === 'li') parts.push('- ')
    for (let i = 0; i < element.childNodes.length; i++) walk(element.childNodes[i]!, pre || tag === 'pre')
    if (block) parts.push('\n')
  }
  walk(root, false)
  return cleanText(parts.join(''))
    .replace(/\n{2,}/g, '\n')
    .replace(//g, ' ')
    .replace(//g, '\n')
    .replace(/^\n+|\n+$/g, '')
}

/** 从 HTML 中提取正文：优先用 Readability 提取文章主体，提取失败时退化为整个页面的文字 */
export function extractArticle(html: string, url: string, parseHtml: (html: string) => HtmlDocument): ExtractedPage {
  const doc = parseHtml(html)
  const base = doc.createElement('base')
  base.href = url
  doc.head?.prepend(base)
  const pageTitle = doc.title?.trim() ?? ''

  // Readability 的类型要求浏览器的 Document：这里的文档也可能来自 Node.js 中的实现，接口相同
  const article = new Readability<HtmlNode>(doc.cloneNode(true) as never, { serializer: (node) => node as unknown as HtmlNode }).parse()
  const articleText = article?.content ? htmlToText(article.content) : ''
  if (article && articleText.length >= 200) {
    // 有些网站的 og:title 只是站点名（如「Vue.js」），这时网页标题（「Introduction | Vue.js」）更具体
    const articleTitle = article.title?.trim() ?? ''
    const title = !articleTitle || (pageTitle.length > articleTitle.length && pageTitle.includes(articleTitle)) ? pageTitle : articleTitle
    return {
      title,
      text: articleText,
      ...(article.siteName ? { siteName: article.siteName } : {}),
      ...(article.byline ? { byline: article.byline } : {}),
      ...(article.publishedTime ? { publishedTime: article.publishedTime } : {}),
    }
  }

  const chrome = doc.querySelectorAll('nav, footer, header, aside, form')
  for (let i = 0; i < chrome.length; i++) chrome[i]!.remove()
  return { title: pageTitle, text: doc.body ? htmlToText(doc.body) : '' }
}
