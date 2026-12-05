/**
 * 把研究报告（Markdown）转换为可以直接打开或打印成 PDF 的 HTML。只支持报告中用到的写法：
 * 标题、段落、列表（可以嵌套）、表格、引用块、分隔线、粗体、行内代码、链接与网址，以及引用标注 [S1]
 * （链接到参考来源中对应的条目）。
 */

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 行内格式：先转义，再处理代码、链接、网址、粗体与引用标注（代码与链接先换成私用区字符的占位符，以免被后面的规则改动） */
function inline(text: string): string {
  const codes: string[] = []
  let html = escapeHtml(text).replace(/`([^`]+)`/g, (_match, code: string) => {
    codes.push(`<code>${code}</code>`)
    return `${codes.length - 1}`
  })
  const links: string[] = []
  const keep = (anchor: string) => {
    links.push(anchor)
    return `${links.length - 1}`
  }
  html = html
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_match, label: string, url: string) => keep(`<a href="${url}">${label}</a>`))
    .replace(/https?:\/\/[^\s<>（）]+[^\s<>（）.,;:!?，。；：！？)]/g, (url) => keep(`<a href="${url}">${url}</a>`))
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[(S\d+(?:\s*[,，、]\s*S\d+)*)\]/g, (_match, group: string) =>
      group.split(/[,，、]/).map((id) => `<a class="cite" href="#${id.trim()}">${id.trim()}</a>`).join(''))
  return html
    .replace(/(\d+)/g, (_match, index: string) => links[Number(index)]!)
    .replace(/(\d+)/g, (_match, index: string) => codes[Number(index)]!)
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const TABLE_SEPARATOR = /^\|?\s*:?-{3,}/

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
}

/** Markdown 正文转换为 HTML 片段 */
export function markdownToHtmlBody(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let paragraph: string[] = []
  // 正在输出的列表：缩进与类型
  const lists: { indent: number, tag: 'ul' | 'ol' }[] = []

  const flushParagraph = () => {
    if (paragraph.length) out.push(`<p>${paragraph.map(inline).join('<br>')}</p>`)
    paragraph = []
  }
  const closeLists = (indent = -1) => {
    while (lists.length && lists.at(-1)!.indent > indent) out.push(`</li></${lists.pop()!.tag}>`)
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const trimmed = line.trim()

    if (!trimmed) {
      flushParagraph()
      continue
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      flushParagraph()
      closeLists()
      const level = heading[1]!.length
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`)
      continue
    }

    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      flushParagraph()
      closeLists()
      out.push('<hr>')
      continue
    }

    // 表格：表头行，下一行是分隔行
    if (trimmed.startsWith('|') && TABLE_SEPARATOR.test(lines[index + 1]?.trim() ?? '')) {
      flushParagraph()
      closeLists()
      const header = tableCells(trimmed)
      const rows: string[][] = []
      index += 2
      while (index < lines.length && lines[index]!.trim().startsWith('|')) rows.push(tableCells(lines[index++]!))
      index--
      out.push(`<table><thead><tr>${header.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr></thead><tbody>${
        rows.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`).join('')
      }</tbody></table>`)
      continue
    }

    const item = line.match(LIST_ITEM)
    if (item) {
      flushParagraph()
      const indent = item[1]!.replace(/\t/g, '  ').length
      const tag = /\d/.test(item[2]!) ? 'ol' : 'ul'
      closeLists(indent)
      const current = lists.at(-1)
      if (current && current.indent === indent && current.tag === tag) out.push('</li>')
      else {
        if (current && current.indent === indent) out.push(`</li></${lists.pop()!.tag}>`)
        out.push(`<${tag}>`)
        lists.push({ indent, tag })
      }
      // 参考来源中的条目：「[S3] 标题」，加上锚点供引用标注跳转
      const source = item[3]!.match(/^\[(S\d+)\]/)
      out.push(source ? `<li id="${source[1]}">${inline(item[3]!)}` : `<li>${inline(item[3]!)}`)
      continue
    }

    if (trimmed.startsWith('>')) {
      flushParagraph()
      closeLists()
      out.push(`<blockquote>${inline(trimmed.replace(/^>\s?/, ''))}</blockquote>`)
      continue
    }

    // 列表项下面缩进的续行
    if (lists.length && /^\s+/.test(line) && !paragraph.length) {
      out.push(`<br>${inline(trimmed)}`)
      continue
    }
    closeLists()
    paragraph.push(trimmed)
  }
  flushParagraph()
  closeLists()
  return out.join('\n')
}

const STYLE = `
  @page { size: A4; margin: 18mm 16mm; }
  body { margin: 0; color: #1f2933; background: #fff; font: 15px/1.75 "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; }
  article { max-width: 860px; margin: 0 auto; padding: 32px 24px; }
  h1 { font-size: 26px; line-height: 1.35; margin: 0 0 20px; padding-bottom: 12px; border-bottom: 3px solid #2f6fdf; }
  h2 { font-size: 20px; margin: 30px 0 12px; padding-left: 10px; border-left: 4px solid #2f6fdf; }
  h3 { font-size: 17px; margin: 22px 0 8px; }
  p, li { margin: 6px 0; }
  ul, ol { padding-left: 24px; }
  table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 13.5px; }
  th, td { border: 1px solid #d5dce6; padding: 7px 9px; text-align: left; vertical-align: top; }
  th { background: #eef3fb; }
  tr:nth-child(even) td { background: #f8fafc; }
  blockquote { margin: 12px 0; padding: 8px 14px; color: #52606d; background: #f5f7fa; border-left: 4px solid #c3cfe2; }
  code { padding: 1px 5px; font-family: Consolas, monospace; font-size: 13px; background: #f0f2f5; border-radius: 4px; }
  a { color: #2f6fdf; text-decoration: none; word-break: break-all; }
  a.cite { display: inline-block; margin: 0 1px; padding: 0 4px; font-size: 11px; line-height: 16px; vertical-align: super; color: #2f6fdf; background: #e8f0fd; border-radius: 4px; }
  hr { border: none; border-top: 1px solid #d5dce6; margin: 24px 0; }
  @media print { article { padding: 0; } a.cite { background: none; } h2, h3 { break-after: avoid; } tr, li { break-inside: avoid; } }
`

/** 完整的 HTML 文档 */
export function markdownToHtml(markdown: string, title: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<article>
${markdownToHtmlBody(markdown)}
</article>
</body>
</html>
`
}
