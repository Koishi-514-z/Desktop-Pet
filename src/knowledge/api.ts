import type { AddOutcome, ChunkInfo, KnowledgeDocument, KnowledgeStats, PendingChunk, SearchHit, SearchRequest } from '@/knowledge/types'
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from '@/composables/desktop'

// 类型在 knowledge/types.ts 中（Agent 也要用到，那里不引用 Tauri）
export type * from '@/knowledge/types'

// 对 Rust 端知识库命令的封装。知识库只在桌面应用中可用

export const knowledgeAvailable = isTauri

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
