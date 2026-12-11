// 本地知识库的类型（与 Rust 端的命令对应），不引用 Tauri，Agent 进程中也可以使用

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
