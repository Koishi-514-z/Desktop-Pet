import { invoke } from '@tauri-apps/api/core'
import { isTauri } from '@/composables/desktop'

// 对 Rust 端知识库命令的封装。知识库只在桌面应用中可用

export const knowledgeAvailable = isTauri

export interface KnowledgeDocument {
  id: number
  name: string
  /** 保存在知识库文件夹中的文件名 */
  file: string
  /** 从授权文件夹加入时的原路径 */
  source: string | null
  size: number
  hash: string
  /** text、docx、pptx、pdf、spreadsheet */
  format: string
  /** 提取出的字数 */
  chars: number
  /** 切分出的片段数量 */
  chunks: number
  /** 有当前向量模型向量的片段数量 */
  embedded: number
  addedAt: number
  indexedAt: number
}

/** 加入一个文件的结果 */
export interface AddOutcome {
  name: string
  document: KnowledgeDocument | null
  /** 知识库中已经有内容相同的文档 */
  duplicate: boolean
  error: string | null
}

export interface KnowledgeStats {
  documents: number
  chunks: number
  embedded: number
  /** 知识库文件夹 */
  path: string | null
}

export interface ChunkInfo {
  id: number
  ordinal: number
  location: string
  text: string
}

export interface PendingChunk {
  id: number
  /** 带着文档名与位置的文字 */
  text: string
}

export interface SearchHit {
  chunkId: number
  documentId: number
  document: string
  /** 位置，如「第 3 页」「报销流程 > 差旅」 */
  location: string
  text: string
  /** 融合排名的得分 */
  score: number
  /** 与查询的余弦相似度（没有向量时为 null） */
  similarity: number | null
  /** 关键词得分 */
  keyword: number
}

export interface SearchRequest {
  query: string
  embedding?: number[]
  embeddingModel?: string
  limit?: number
  documentIds?: number[]
}

function call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!knowledgeAvailable) return Promise.reject(new Error('知识库需要在桌面应用中使用'))
  return invoke<T>(command, args)
}

export function listDocuments(model?: string): Promise<KnowledgeDocument[]> {
  return call('knowledge_list', { model: model ?? null })
}

export function getStats(model?: string): Promise<KnowledgeStats> {
  return call('knowledge_stats', { model: model ?? null })
}

/** 从授权的文件夹中加入文件或文件夹（文件夹中的文档，包括子文件夹） */
export function addPaths(roots: string[], paths: string[], model?: string): Promise<AddOutcome[]> {
  return call('knowledge_add_paths', { roots, paths, model: model ?? null })
}

/** 加入拖进来的文件：内容以原始字节发送 */
export function addFile(name: string, data: ArrayBuffer, model?: string): Promise<AddOutcome> {
  if (!knowledgeAvailable) return Promise.reject(new Error('知识库需要在桌面应用中使用'))
  return invoke<AddOutcome>('knowledge_add_bytes', new Uint8Array(data), {
    headers: { 'x-file-name': encodeURIComponent(name), ...(model ? { 'x-embedding-model': encodeURIComponent(model) } : {}) },
  })
}

/** 重新提取与切分文档（向量需要重新生成） */
export function reindexDocument(id: number): Promise<void> {
  return call('knowledge_reindex', { id })
}

/** 移除文档，返回移除的数量 */
export function removeDocuments(ids: number[]): Promise<number> {
  return call('knowledge_remove', { ids })
}

export function getChunks(documentId: number, limit = 50, offset = 0): Promise<ChunkInfo[]> {
  return call('knowledge_chunks', { documentId, limit, offset })
}

export function getPendingChunks(model: string, limit: number): Promise<PendingChunk[]> {
  return call('knowledge_pending', { model, limit })
}

export function setEmbeddings(model: string, items: { id: number, embedding: number[] }[]): Promise<number> {
  return call('knowledge_set_embeddings', { model, items })
}

export function searchKnowledge(request: SearchRequest): Promise<SearchHit[]> {
  return call('knowledge_search', { request })
}
