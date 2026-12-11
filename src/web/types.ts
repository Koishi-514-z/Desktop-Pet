// 网页搜索与读取网页的类型：不引用 Tauri 或浏览器 API，Agent 进程中也可以使用

/** 网页搜索服务 */
export type SearchProvider = 'tavily' | 'brave' | 'searxng'

export interface SearchSettings {
  provider: SearchProvider | 'none'
  tavilyKey: string
  braveKey: string
  /** 自建 SearXNG 实例的地址，如 http://localhost:8080（需要在实例中启用 JSON 格式） */
  searxngUrl: string
}

export interface WebResult {
  title: string
  url: string
  snippet: string
  /** 发布时间（如果搜索服务提供） */
  publishedAt?: string
}

export interface WebSearchResponse {
  results: WebResult[]
  /** 搜索服务直接给出的简短回答（仅 Tavily） */
  answer?: string
}

export interface WebPage {
  /** 最终的网址（跟随重定向后） */
  url: string
  title: string
  siteName?: string
  byline?: string
  publishedTime?: string
  /** 正文 */
  text: string
  truncated: boolean
  totalChars: number
}
