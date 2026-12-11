import type { SearchProvider, SearchSettings, WebSearchResponse } from '@/web/types'
import { httpFetch } from '@/utils/http'
import { searchWeb } from '@/web/search-api'

// 类型在 web/types.ts 中（Agent 也要用到）
export type { SearchProvider, SearchSettings, WebResult, WebSearchResponse } from '@/web/types'

export const SEARCH_PROVIDERS: { id: SearchProvider, name: string, description: string }[] = [
  { id: 'tavily', name: 'Tavily', description: '为 AI 设计的搜索接口，结果附带网页摘要，每月有免费额度（tavily.com）' },
  { id: 'brave', name: 'Brave Search', description: '独立索引的搜索引擎接口，每月有免费额度（brave.com/search/api）' },
  { id: 'searxng', name: 'SearXNG', description: '自建的开源元搜索引擎，免费，需要在实例设置中启用 JSON 格式' },
]

/** 使用设置中的搜索服务搜索互联网（桌面应用中由 Rust 端发请求，不受跨域限制） */
export function webSearch(query: string, settings: SearchSettings, options: { limit?: number, signal?: AbortSignal } = {}): Promise<WebSearchResponse> {
  return searchWeb(httpFetch, query, settings, options)
}
