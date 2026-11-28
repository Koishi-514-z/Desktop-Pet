import type { EmbeddingModel } from 'ai'
import type { AddOutcome, KnowledgeDocument, KnowledgeStats, SearchHit } from '@/knowledge/api'
import type { ModelChoice } from '@/stores/agent'
import { StorageSerializers, useLocalStorage } from '@vueuse/core'
import { embed, embedMany } from 'ai'
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import * as api from '@/knowledge/api'
import { useMemoryStore } from '@/stores/memory'
import { useProvidersStore } from '@/stores/providers'
import { useToolsStore } from '@/stores/tools'
import { resolveEmbeddingModel, supportsEmbedding } from '@/utils/llm'

/** 每批生成向量的片段数量 */
export const EMBED_BATCH = 32
/** 生成一批向量、一次查询向量的超时 */
const EMBED_TIMEOUT = 60_000
const QUERY_TIMEOUT = 15_000

export interface KnowledgeSearchResult {
  hits: SearchHit[]
  /** 没有用到向量（没有配置 Embedding 模型、生成查询向量失败，或者片段还没有生成向量）的原因 */
  keywordOnly?: string
}

/**
 * 本地知识库：用户放入的文档，提取文字、切分成片段（Rust 端），生成向量（这里调用 Embedding 模型），
 * 检索时按向量与关键词混合排名。由「知识库」技能检索与管理，在设置的 Knowledge 页中查看与管理
 */
export const useKnowledgeStore = defineStore('knowledge', () => {
  const providersStore = useProvidersStore()
  const memoryStore = useMemoryStore()
  const available = api.knowledgeAvailable

  // 生成向量的模型；为 null 时使用长期记忆的 Embedding 模型
  const embeddingModel = useLocalStorage<ModelChoice | null>('settings/knowledge/embeddingModel', null, { serializer: StorageSerializers.object })

  const documents = ref<KnowledgeDocument[]>([])
  const stats = ref<KnowledgeStats | null>(null)
  const loaded = ref(false)
  // 正在生成向量：完成数与总数
  const indexing = ref<{ done: number, total: number } | null>(null)
  // 最近一次生成向量或刷新时的错误
  const lastError = ref('')

  /** 当前的向量模型：知识库自己的设置，没有时用长期记忆的设置；都没有或配置失效时返回 null */
  function resolveEmbedding(): { model: EmbeddingModel, id: string } | null {
    const choice = embeddingModel.value ?? memoryStore.embeddingModel
    if (!choice?.modelId) return null
    const provider = providersStore.getProviderById(choice.providerId)
    if (!provider || !supportsEmbedding(provider)) return null
    // 以模型 id 区分向量：只有同一模型生成的向量才能互相比较
    return { model: resolveEmbeddingModel(provider, choice.modelId), id: choice.modelId }
  }

  async function refresh() {
    if (!available) return
    try {
      const model = resolveEmbedding()?.id
      const [list, summary] = await Promise.all([api.listDocuments(model), api.getStats(model)])
      documents.value = list
      stats.value = summary
      loaded.value = true
    }
    catch (error) {
      lastError.value = `读取知识库失败：${error instanceof Error ? error.message : String(error)}`
    }
  }

  async function ensureLoaded() {
    if (!loaded.value) await refresh()
  }

  // ===== 生成向量 =====

  let indexingPromise: Promise<void> | null = null
  // 生成的过程中又有了新的片段（又加入了文档）：这一轮结束后再检查一遍
  let rerun = false

  /** 为还没有当前模型向量的片段生成向量（加入文档、换了模型、重新切分之后）；正在生成时返回同一个任务 */
  function embedPending(): Promise<void> {
    if (indexingPromise) {
      rerun = true
      return indexingPromise
    }
    indexingPromise = (async () => {
      do {
        rerun = false
        await embedRound()
      } while (rerun)
    })().finally(() => {
      indexingPromise = null
    })
    return indexingPromise
  }

  /** 一轮：为还没有当前模型向量的片段生成向量 */
  async function embedRound() {
    const embedding = resolveEmbedding()
    if (!available || !embedding) return
    try {
      await refresh()
      const total = Math.max(0, (stats.value?.chunks ?? 0) - (stats.value?.embedded ?? 0))
      if (total === 0) return
      indexing.value = { done: 0, total }
      for (;;) {
        const pending = await api.getPendingChunks(embedding.id, EMBED_BATCH)
        if (pending.length === 0) break
        const { embeddings } = await embedMany({
          model: embedding.model,
          values: pending.map((item) => item.text),
          abortSignal: AbortSignal.timeout(EMBED_TIMEOUT),
        })
        const updated = await api.setEmbeddings(embedding.id, pending.map((item, index) => ({ id: item.id, embedding: embeddings[index]! })))
        if (updated === 0) break
        indexing.value = { done: Math.min(total, indexing.value!.done + updated), total: Math.max(total, indexing.value!.done + updated) }
      }
      lastError.value = ''
    }
    catch (error) {
      lastError.value = `生成向量失败：${error instanceof Error ? error.message : String(error)}`
      console.warn('[knowledge]', lastError.value)
    }
    finally {
      indexing.value = null
      await refresh()
    }
  }

  /** 等待正在生成的向量，最多等 timeout 毫秒；返回是否已经完成 */
  async function waitForIndexing(timeout: number): Promise<boolean> {
    const running = indexingPromise
    if (!running) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    const finished = await Promise.race([
      running.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeout) }),
    ])
    clearTimeout(timer)
    return finished
  }

  // ===== 加入与移除 =====

  async function afterAdding(outcomes: AddOutcome[]): Promise<AddOutcome[]> {
    await refresh()
    if (outcomes.some((outcome) => outcome.document && !outcome.duplicate)) void embedPending()
    return outcomes
  }

  /** 加入拖进来或选择的文件 */
  async function addFiles(files: Pick<File, 'name' | 'arrayBuffer'>[]): Promise<AddOutcome[]> {
    const model = resolveEmbedding()?.id
    const outcomes: AddOutcome[] = []
    for (const file of files) {
      try {
        outcomes.push(await api.addFile(file.name, await file.arrayBuffer(), model))
      }
      catch (error) {
        outcomes.push({ name: file.name, document: null, duplicate: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return afterAdding(outcomes)
  }

  /** 加入授权文件夹中的文件或文件夹 */
  async function addPaths(paths: string[]): Promise<AddOutcome[]> {
    const tools = useToolsStore()
    const outcomes = await api.addPaths(tools.rootPaths, paths.map((path) => tools.resolvePath(path)), resolveEmbedding()?.id)
    return afterAdding(outcomes)
  }

  async function remove(ids: number[]): Promise<number> {
    const count = await api.removeDocuments(ids)
    await refresh()
    return count
  }

  async function reindex(id: number): Promise<void> {
    await api.reindexDocument(id)
    await refresh()
    void embedPending()
  }

  // ===== 检索 =====

  /** 混合检索：先生成查询的向量（失败时只按关键词检索） */
  async function search(query: string, options: { limit?: number, documentIds?: number[] } = {}): Promise<KnowledgeSearchResult> {
    const embedding = resolveEmbedding()
    let vector: number[] | undefined
    let keywordOnly: string | undefined
    if (!embedding) {
      keywordOnly = '没有配置 Embedding 模型，只按关键词检索'
    }
    else {
      try {
        vector = (await embed({ model: embedding.model, value: query, abortSignal: AbortSignal.timeout(QUERY_TIMEOUT), maxRetries: 0 })).embedding
      }
      catch (error) {
        keywordOnly = `生成查询向量失败，只按关键词检索：${error instanceof Error ? error.message : String(error)}`
      }
    }
    if (vector && stats.value && stats.value.embedded === 0 && stats.value.chunks > 0) {
      keywordOnly = '文档还没有生成向量，只按关键词检索'
    }
    const hits = await api.searchKnowledge({
      query,
      ...(vector ? { embedding: vector, embeddingModel: embedding!.id } : {}),
      limit: options.limit ?? 6,
      ...(options.documentIds?.length ? { documentIds: options.documentIds } : {}),
    })
    return keywordOnly ? { hits, keywordOnly } : { hits }
  }

  // 换了向量模型：重新统计，并为已有的片段生成新模型的向量
  watch(() => resolveEmbedding()?.id, () => {
    void refresh().then(() => embedPending())
  })

  if (available) {
    void refresh()
    // 启动后在后台补全向量，不阻塞界面
    setTimeout(() => void embedPending(), 4000)
  }

  return {
    available,
    embeddingModel,
    documents,
    stats,
    loaded,
    indexing,
    lastError,
    resolveEmbedding,
    refresh,
    ensureLoaded,
    embedPending,
    waitForIndexing,
    addFiles,
    addPaths,
    remove,
    reindex,
    search,
  }
})
