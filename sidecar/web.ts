import type { WebHost } from '@/agent/host'
import type { HostState } from '@/agent/remote/protocol'
import type { ExtractedPage, PageReaderEnv } from '@/web/reader'
import { parseHTML } from 'linkedom'
import { extractArticle } from '@/web/article'
import { createPageReader } from '@/web/reader'
import { searchWeb } from '@/web/search-api'

/**
 * Agent 进程中直接实现的网页能力：用 Node.js 的 fetch（不受跨域限制，走系统代理，见 proxy.ts）调用搜索服务、读取网页，
 * 不经过界面，界面断开（如刷新）时深度研究也能继续。
 *
 * 搜索服务的设置在每次运行开始时由界面发来（HostState.web.search）；没有发来时（旧的界面）搜索仍由界面完成。
 * 读取网页要从 HTML 中提取正文，需要 DOM：Agent 进程中用 linkedom 解析（见 extractPage）
 */
export interface LocalWebOptions {
  /** 发请求；默认用全局的 fetch（已经配置了系统代理） */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** 从 HTML 中提取正文；没有提供时读取网页仍由界面完成 */
  extract?: PageReaderEnv['extract']
}

export function createLocalWebHost(state: HostState['web'], options: LocalWebOptions = {}): Partial<WebHost> {
  // 调用时才取全局的 fetch：启动时会换成走代理的（见 installProxy）
  const request = (url: string, init: RequestInit) => (options.fetch ?? globalThis.fetch)(url, init)
  const host: Partial<WebHost> = {}

  const settings = state.search
  if (settings) {
    host.canSearch = () => settings.provider !== 'none'
    host.search = (query, searchOptions) => searchWeb(request, query, settings, searchOptions)
  }

  if (options.extract) {
    // 不自动跟随重定向：每一跳都重新校验网址，避免被重定向到内网地址
    const read = createPageReader({ fetch: (url, init) => request(url, { ...init, redirect: 'manual' }), extract: options.extract })
    host.fetchPage = (url, pageOptions) => read(url, pageOptions)
  }
  return host
}

/** 从 HTML 中提取正文：用 linkedom 解析（Node.js 中没有 DOMParser），提取的方法与界面中相同 */
export function extractPage(html: string, url: string): ExtractedPage {
  return extractArticle(html, url, (source) => parseHTML(source).document)
}
