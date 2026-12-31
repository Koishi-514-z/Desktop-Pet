import type { BackgroundHost, KnowledgeHost, MemoryHost, ResearchHost, SchedulesHost, TasksHost, WebHost } from '@/agent/host'
import type { AddOutcome } from '@/knowledge/api'
import * as memoryApi from '@/memory/api'
import { createReportId, loadReport, storeReport } from '@/research/store'
import { useBackgroundTasksStore } from '@/stores/background-tasks'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useMemoryStore } from '@/stores/memory'
import { useSchedulesStore } from '@/stores/schedules'
import { useTasksStore } from '@/stores/tasks'
import { useToolsStore } from '@/stores/tools'
import { loadDocument } from '@/utils/documents'
import { fetchPage } from '@/web/page'
import { webSearch } from '@/web/search'

// 用户的数据（待办、定时任务、记忆、知识库、研究报告）、后台任务与网页：由对应的 store 管理

export const tasksHost: TasksHost = {
  list: async () => useTasksStore().tasks,
  create: async (input) => useTasksStore().createTask(input),
  update: async (id, patch) => useTasksStore().updateTask(id, patch),
  complete: async (id) => useTasksStore().completeTask(id),
  delete: async (ids) => useTasksStore().deleteTasks(ids),
}

export const schedulesHost: SchedulesHost = {
  list: async () => useSchedulesStore().sorted,
  create: async (input) => useSchedulesStore().create(input),
  update: async (id, patch) => useSchedulesStore().update(id, patch),
  delete: async (ids) => useSchedulesStore().remove(ids),
  run: async (id) => useSchedulesStore().runNow(id),
}

export const backgroundHost: BackgroundHost = {
  tasks: () => useBackgroundTasksStore().running.map(({ id, title, startedAt, progress, steerable }) => ({ id, title, startedAt, progress, steerable })),
  steer: async (id, text) => {
    if (!useBackgroundTasksStore().steer(id, text)) throw new Error('这个任务已经结束，或者不能补充要求')
  },
  stop: async (id) => {
    if (!useBackgroundTasksStore().stop(id)) throw new Error('这个任务已经结束了')
  },
}

export const memoryHost: MemoryHost = {
  list: (options) => memoryApi.listMemories(options),
  // 只是查看，不记录访问
  search: async (query) => (await useMemoryStore().search({ text: query, keywords: query }, { touch: false })).memories,
  get: (ids) => memoryApi.getMemories(ids),
  forget: async (ids) => {
    const count = await memoryApi.archiveMemories(ids, { source: 'skill', batch: memoryApi.createBatchId('forget-request') })
    useMemoryStore().markChanged()
    return count
  },
}

export const knowledgeHost: KnowledgeHost = {
  documents: () => useKnowledgeStore().documents,
  list: async ({ refresh = false } = {}) => {
    const store = useKnowledgeStore()
    await (refresh ? store.refresh() : store.ensureLoaded())
    return store.documents
  },
  search: (query, options) => useKnowledgeStore().search(query, options),
  addPaths: (paths) => useKnowledgeStore().addPaths(paths),
  addDocuments: async (ids) => {
    const missing: AddOutcome[] = []
    const files = []
    for (const id of ids) {
      const document = await loadDocument(id)
      if (document) files.push({ name: document.name, arrayBuffer: () => document.data.arrayBuffer() })
      else missing.push({ name: id, document: null, duplicate: false, error: `找不到文件 ${id}，它可能已经被删除` })
    }
    return [...missing, ...await useKnowledgeStore().addFiles(files)]
  },
  canEmbed: () => useKnowledgeStore().resolveEmbedding() !== null,
  waitForIndexing: (timeout) => useKnowledgeStore().waitForIndexing(timeout),
  remove: (ids) => useKnowledgeStore().remove(ids),
}

export const researchHost: ResearchHost = {
  saveReport: async (input) => {
    const report = { id: createReportId(), ...input, createdAt: Date.now() }
    await storeReport(report)
    return report
  },
  loadReport: (id) => loadReport(id),
}

/** 搜索服务的设置在 设置 → 工具 中；读取网页在桌面应用中通过 Rust 端发起请求，不受跨域限制 */
export const webHost: WebHost = {
  canSearch: () => useToolsStore().search.provider !== 'none',
  search: (query, options) => webSearch(query, useToolsStore().search, options),
  fetchPage: (url, options) => fetchPage(url, options),
}
