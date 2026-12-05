import { getJson, KV_STORE, setJson, withStore } from '@/utils/db'

/**
 * 深度研究的报告保存在 IndexedDB 中（最近 20 份）：研究完成后再要求保存为文件时（如下一轮说「存到桌面」），
 * 可以按 reportId 取出完整的报告，不需要模型把全文再写一遍
 */

export interface StoredReport {
  id: string
  title: string
  topic: string
  markdown: string
  createdAt: number
}

const INDEX_KEY = 'research/index'
const MAX_REPORTS = 20
const keyOf = (id: string) => `research/report/${id}`

// 内存中也保留一份：读写 IndexedDB 失败时仍然可以在这次运行中使用
const cache = new Map<string, StoredReport>()
let latestId: string | undefined

export function createReportId(): string {
  return `rpt_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

export async function storeReport(report: StoredReport): Promise<void> {
  cache.set(report.id, report)
  latestId = report.id
  try {
    const index = (await getJson<string[]>(INDEX_KEY)) ?? []
    const ids = [report.id, ...index.filter((id) => id !== report.id)]
    await setJson(keyOf(report.id), report)
    await setJson(INDEX_KEY, ids.slice(0, MAX_REPORTS))
    for (const id of ids.slice(MAX_REPORTS)) {
      cache.delete(id)
      await withStore(KV_STORE, 'readwrite', (store) => store.delete(keyOf(id)))
    }
  }
  catch (error) {
    console.warn('[research] 保存报告失败：', error)
  }
}

/** 按 id 取出报告；省略 id 时为最近的一份 */
export async function loadReport(id?: string): Promise<StoredReport | undefined> {
  const target = id?.trim() || latestId
  if (target && cache.has(target)) return cache.get(target)
  try {
    const key = target ?? (await getJson<string[]>(INDEX_KEY))?.[0]
    return key ? await getJson<StoredReport>(keyOf(key)) : undefined
  }
  catch (error) {
    console.warn('[research] 读取报告失败：', error)
    return undefined
  }
}
