/**
 * 深度研究中的证据与严谨性检查：
 * - 来源（Source）：用 read_webpage 读过原文的网页，编号为 S1、S2……；搜索结果的摘要不算证据；
 * - 发现（Finding）：一条具体的主张，附上支持它（以及与它相反）的原文引文；
 * - 引文必须能在来源的原文中逐字找到（容许空白、全角半角、引号样式与省略号的差别），对不上的不予记录；
 * - 交叉验证按独立的网站计数：同一网站的多个页面只算一个来源；
 * - 报告中的引用标注 [S1] 必须对应到发现的证据来源。
 */

export interface Source {
  /** 编号，如 S3 */
  id: string
  url: string
  title: string
  /** 独立站点，交叉验证据此计数，如 github.com/coqui-ai、arxiv.org */
  site: string
  siteName?: string
  publishedAt?: string
  /** 读取的时间 */
  fetchedAt: number
  /** 读到的正文 */
  text: string
  /** 网页较长，只读了前面一部分 */
  truncated: boolean
}

export interface Evidence {
  /** 来源编号 */
  sourceId: string
  /** 从来源原文中逐字摘录的引文 */
  quote: string
  /** 核验时判断引文只部分支持主张：说明支持了哪部分 */
  partial?: string
}

export interface Finding {
  /** 编号，如 F2 */
  id: string
  claim: string
  /** 回答的研究问题（从 1 开始） */
  question?: number
  support: Evidence[]
  against: Evidence[]
}

/** verified：两个以上的独立网站支持；single：只有一个网站支持；conflict：存在相反的说法 */
export type FindingStatus = 'verified' | 'single' | 'conflict'

export const STATUS_LABELS: Record<FindingStatus, string> = {
  verified: '已交叉验证',
  single: '单一来源',
  conflict: '存在相反说法',
}

/** 引文的最短长度（规范化后的字数），太短的片段说明不了问题，也容易碰巧匹配 */
export const MIN_QUOTE_CHARS = 8
/** 引文的最大长度：只摘录最关键的一两句 */
export const MAX_QUOTE_CHARS = 500
// 按省略号分开的每一段的最短长度
const MIN_FRAGMENT_CHARS = 4

// ===== 站点 =====

// 这些后缀之前还有一级才是网站的域名，如 example.com.cn
const SECOND_LEVEL_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'com.au', 'org.au', 'com.hk', 'com.tw', 'com.sg', 'co.kr', 'com.br', 'co.in',
])
// 代码与模型托管平台：不同的账号是不同的作者，按「平台/账号」区分
const HOSTING_PLATFORMS = new Set(['github.com', 'gitlab.com', 'gitee.com', 'huggingface.co'])

/** 网页所属的独立站点：同一网站（含子域名）的页面算同一个来源 */
export function siteOf(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  }
  catch {
    return url
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
  if (/^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.')) return host
  const labels = host.split('.')
  const lastTwo = labels.slice(-2).join('.')
  const domain = SECOND_LEVEL_SUFFIXES.has(lastTwo) && labels.length >= 3 ? labels.slice(-3).join('.') : lastTwo
  if (HOSTING_PLATFORMS.has(domain)) {
    const owner = parsed.pathname.split('/').filter(Boolean)[0]
    if (owner) return `${domain}/${owner.toLowerCase()}`
  }
  return domain
}

// ===== 引文核对 =====

// 各种引号、书名号：摘录时常被改动，不参与比较
const QUOTE_MARKS = /[“”„‟"'‘’`「」『』《》〈〉]/g
const DASHES = /[‐‑‒–—―－]/g

/** 规范化后再比较：统一全角半角与大小写，去掉空白与引号 */
export function normalizeForMatch(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(QUOTE_MARKS, '').replace(DASHES, '-').replace(/\s+/g, '')
}

/** 引文能否在原文中找到：引文中有省略号时分成几段，每段都要按顺序出现在原文中 */
export function quoteInText(quote: string, text: string): boolean {
  const fragments = quote.split(/\.{3,}|…+|⋯+/).map(normalizeForMatch).filter(Boolean)
  if (fragments.length === 0 || fragments.some((fragment) => fragment.length < MIN_FRAGMENT_CHARS)) return false
  const haystack = normalizeForMatch(text)
  let position = 0
  for (const fragment of fragments) {
    const index = haystack.indexOf(fragment, position)
    if (index === -1) return false
    position = index + fragment.length
  }
  return true
}

/** 检查一条证据：来源存在、引文长度合适、能在原文中找到。有问题时返回原因 */
export function checkEvidence(evidence: Evidence, sources: ReadonlyMap<string, Source>): string | undefined {
  const source = sources.get(evidence.sourceId.trim().toUpperCase())
  if (!source) return `没有编号为 ${evidence.sourceId} 的来源：只能引用用 read_webpage 读过的网页（搜索结果的摘要不能作为证据）`
  if (normalizeForMatch(evidence.quote).length < MIN_QUOTE_CHARS) return '引文太短：请摘录能说明问题的完整句子'
  if (evidence.quote.length > MAX_QUOTE_CHARS) return `引文太长（${evidence.quote.length} 字）：只摘录最关键的一两句，${MAX_QUOTE_CHARS} 字以内`
  if (!quoteInText(evidence.quote, source.text)) {
    return `在 ${source.id} 的原文中找不到这段引文：请从原文中逐字复制，不要改写、翻译、概括或把不相邻的句子拼在一起（不相邻的部分之间用「……」隔开）`
  }
  return undefined
}

// ===== 交叉验证 =====

/** 支持这条发现的独立站点 */
export function supportSites(finding: Finding, sources: ReadonlyMap<string, Source>): string[] {
  return [...new Set(finding.support.map((evidence) => sources.get(evidence.sourceId)?.site).filter((site): site is string => !!site))]
}

export function findingStatus(finding: Finding, sources: ReadonlyMap<string, Source>): FindingStatus {
  if (finding.against.length > 0) return 'conflict'
  return supportSites(finding, sources).length >= 2 ? 'verified' : 'single'
}

// ===== 报告中的引用 =====

// 引用标注：[S1]、[S1, S3]、[S1、S3]
const CITATION = /\[\s*(S\d+(?:\s*[,，、;；]\s*S\d+)*)\s*\]/gi

/** 报告中引用的来源编号（按第一次出现的顺序，不重复） */
export function citedIds(markdown: string): string[] {
  const ids = [...markdown.matchAll(CITATION)].flatMap((match) => match[1]!.split(/[,，、;；]/).map((id) => id.trim().toUpperCase()))
  return [...new Set(ids)]
}

/** 去掉指定编号的引用标注（对应不到来源的） */
export function removeCitations(markdown: string, ids: ReadonlySet<string>): string {
  return markdown.replace(CITATION, (_match, group: string) => {
    const kept = group.split(/[,，、;；]/).map((id) => id.trim().toUpperCase()).filter((id) => !ids.has(id))
    return kept.length ? `[${kept.join('][')}]` : ''
  })
}

export interface CitationCheck {
  /** 引用了不存在、或者不是证据来源的编号 */
  unknown: string[]
  /** 没有注明出处的陈述 */
  uncited: string[]
  /** 需要注明出处的行数 */
  contentLines: number
}

// 这些小节是对研究本身的说明，不需要逐句注明出处
const META_SECTION = /局限|不足|说明|方法|附注|limitation|method|note/i
// 太短的行（如「优点：」）不检查
const MIN_CHECKED_LINE = 14

/**
 * 检查报告中的引用：每个标注都要对应到证据来源；正文中的陈述（段落、列表项、表格的内容行）要注明出处。
 * 标题、表头、局限与说明类的小节、写明「未找到」的行不检查
 */
export function checkCitations(markdown: string, allowed: ReadonlySet<string>): CitationCheck {
  const unknown = citedIds(markdown).filter((id) => !allowed.has(id))
  const uncited: string[] = []
  let contentLines = 0
  let meta = false
  const lines = markdown.split('\n')
  lines.forEach((raw, index) => {
    const line = raw.trim()
    const heading = line.match(/^#{1,6}\s+(.*)$/)
    if (heading) {
      meta = META_SECTION.test(heading[1]!)
      return
    }
    if (meta || !line || /^\|?\s*:?-{3,}/.test(line) || /^[-*_]{3,}$/.test(line)) return
    // 表头：下一行是分隔行
    if (line.startsWith('|') && /^\|?\s*:?-{3,}/.test(lines[index + 1]?.trim() ?? '')) return
    const text = line.replace(/^([-*+]|\d+[.)])\s+/, '').replace(/^>\s*/, '')
    if (text.length < MIN_CHECKED_LINE || /未找到|没有找到|暂无可靠/.test(text)) return
    contentLines++
    if (!citedIds(text).length) uncited.push(text)
  })
  return { unknown, uncited, contentLines }
}
