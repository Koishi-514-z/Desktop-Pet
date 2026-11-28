//! 知识库的 SQLite 存储：文档与切分出的片段，片段的向量按生成它的模型区分。

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::chunk::Chunk;
use super::search::{rank, Entry};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
  pub id: i64,
  pub name: String,
  /// 保存在知识库文件夹中的文件名
  pub file: String,
  /// 从授权文件夹加入时的原路径
  pub source: Option<String>,
  pub size: i64,
  pub hash: String,
  /// 内容格式：text、docx、pptx、pdf、spreadsheet
  pub format: String,
  /// 提取出的字数
  pub chars: i64,
  pub chunks: i64,
  /// 有当前模型向量的片段数量（查询时传入了模型）
  pub embedded: i64,
  pub added_at: i64,
  pub indexed_at: i64,
}

/// 待生成向量的片段：text 带着文档名与位置（向量检索时上下文更完整）
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingChunk {
  pub id: i64,
  pub text: String,
}

#[derive(Debug, Deserialize)]
pub struct EmbeddingItem {
  pub id: i64,
  pub embedding: Vec<f32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkInfo {
  pub id: i64,
  pub ordinal: i64,
  pub location: String,
  pub text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
  pub query: String,
  pub embedding: Option<Vec<f32>>,
  pub embedding_model: Option<String>,
  pub limit: Option<usize>,
  /// 只在这些文档中检索
  pub document_ids: Option<Vec<i64>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
  pub chunk_id: i64,
  pub document_id: i64,
  pub document: String,
  pub location: String,
  pub text: String,
  pub score: f32,
  /// 与查询的余弦相似度（没有向量时为空）
  pub similarity: Option<f32>,
  /// 关键词得分
  pub keyword: f32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
  pub documents: i64,
  pub chunks: i64,
  pub embedded: i64,
}

/// 检索用的缓存：所有片段的文字与某个模型的向量；知识库变动后失效
struct Cache {
  model: Option<String>,
  entries: Vec<Entry>,
}

pub struct KnowledgeDb {
  conn: Connection,
  cache: Option<Cache>,
}

const DOCUMENT_COLUMNS: &str = "d.id, d.name, d.file, d.source, d.size, d.hash, d.format, d.chars, d.added_at, d.indexed_at";

fn encode_embedding(embedding: &[f32]) -> Vec<u8> {
  embedding.iter().flat_map(|v| v.to_le_bytes()).collect()
}

fn decode_embedding(blob: &[u8]) -> Option<Vec<f32>> {
  if blob.is_empty() || !blob.len().is_multiple_of(4) {
    return None;
  }
  Some(blob.as_chunks::<4>().0.iter().map(|bytes| f32::from_le_bytes(*bytes)).collect())
}

impl KnowledgeDb {
  pub fn open(path: &Path) -> rusqlite::Result<Self> {
    Self::init(Connection::open(path)?)
  }

  #[cfg(test)]
  pub fn open_in_memory() -> rusqlite::Result<Self> {
    Self::init(Connection::open_in_memory()?)
  }

  fn init(conn: Connection) -> rusqlite::Result<Self> {
    conn.execute_batch(
      "PRAGMA foreign_keys = ON;
       CREATE TABLE IF NOT EXISTS documents (
         id          INTEGER PRIMARY KEY,
         name        TEXT NOT NULL,
         file        TEXT NOT NULL,
         source      TEXT,
         size        INTEGER NOT NULL,
         hash        TEXT NOT NULL,
         format      TEXT NOT NULL,
         chars       INTEGER NOT NULL,
         added_at    INTEGER NOT NULL,
         indexed_at  INTEGER NOT NULL
       );
       CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_hash ON documents (hash);
       CREATE TABLE IF NOT EXISTS chunks (
         id               INTEGER PRIMARY KEY,
         document_id      INTEGER NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
         ordinal          INTEGER NOT NULL,
         location         TEXT NOT NULL,
         text             TEXT NOT NULL,
         embedding        BLOB,
         embedding_model  TEXT
       );
       CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks (document_id);",
    )?;
    Ok(Self { conn, cache: None })
  }

  fn invalidate(&mut self) {
    self.cache = None;
  }

  fn row_to_document(row: &rusqlite::Row) -> rusqlite::Result<Document> {
    Ok(Document {
      id: row.get(0)?,
      name: row.get(1)?,
      file: row.get(2)?,
      source: row.get(3)?,
      size: row.get(4)?,
      hash: row.get(5)?,
      format: row.get(6)?,
      chars: row.get(7)?,
      added_at: row.get(8)?,
      indexed_at: row.get(9)?,
      chunks: row.get(10)?,
      embedded: row.get(11)?,
    })
  }

  /// 文档列表（最近加入的在前）；model 为当前的向量模型，用于统计已经生成向量的片段
  pub fn list(&self, model: Option<&str>) -> rusqlite::Result<Vec<Document>> {
    let mut statement = self.conn.prepare(&format!(
      "SELECT {DOCUMENT_COLUMNS},
         (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id),
         (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id AND c.embedding IS NOT NULL AND c.embedding_model IS ?1)
       FROM documents d ORDER BY d.added_at DESC, d.id DESC"
    ))?;
    let rows = statement.query_map([model], Self::row_to_document)?;
    rows.collect()
  }

  pub fn get(&self, id: i64, model: Option<&str>) -> rusqlite::Result<Option<Document>> {
    self
      .conn
      .query_row(
        &format!(
          "SELECT {DOCUMENT_COLUMNS},
             (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id),
             (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id AND c.embedding IS NOT NULL AND c.embedding_model IS ?2)
           FROM documents d WHERE d.id = ?1"
        ),
        params![id, model],
        Self::row_to_document,
      )
      .optional()
  }

  pub fn find_by_hash(&self, hash: &str) -> rusqlite::Result<Option<i64>> {
    self.conn.query_row("SELECT id FROM documents WHERE hash = ?1", [hash], |row| row.get(0)).optional()
  }

  /// 加入一个文档与它的片段，返回文档 id
  #[allow(clippy::too_many_arguments)]
  pub fn insert(&mut self, name: &str, file: &str, source: Option<&str>, size: i64, hash: &str, format: &str, chars: i64, chunks: &[Chunk], now: i64) -> rusqlite::Result<i64> {
    let transaction = self.conn.transaction()?;
    transaction.execute(
      "INSERT INTO documents (name, file, source, size, hash, format, chars, added_at, indexed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
      params![name, file, source, size, hash, format, chars, now],
    )?;
    let id = transaction.last_insert_rowid();
    insert_chunks(&transaction, id, chunks)?;
    transaction.commit()?;
    self.invalidate();
    Ok(id)
  }

  /// 重新切分：替换文档的所有片段（向量需要重新生成）
  pub fn replace_chunks(&mut self, id: i64, format: &str, chars: i64, chunks: &[Chunk], now: i64) -> rusqlite::Result<()> {
    let transaction = self.conn.transaction()?;
    transaction.execute("DELETE FROM chunks WHERE document_id = ?1", [id])?;
    insert_chunks(&transaction, id, chunks)?;
    transaction.execute("UPDATE documents SET format = ?2, chars = ?3, indexed_at = ?4 WHERE id = ?1", params![id, format, chars, now])?;
    transaction.commit()?;
    self.invalidate();
    Ok(())
  }

  /// 删除文档，返回被删除的文档（用于删除保存的文件）
  pub fn delete(&mut self, ids: &[i64]) -> rusqlite::Result<Vec<Document>> {
    let mut removed = Vec::new();
    for id in ids {
      if let Some(document) = self.get(*id, None)? {
        self.conn.execute("DELETE FROM documents WHERE id = ?1", [id])?;
        removed.push(document);
      }
    }
    self.invalidate();
    Ok(removed)
  }

  pub fn chunks(&self, document_id: i64, limit: usize, offset: usize) -> rusqlite::Result<Vec<ChunkInfo>> {
    let mut statement = self.conn.prepare("SELECT id, ordinal, location, text FROM chunks WHERE document_id = ?1 ORDER BY ordinal LIMIT ?2 OFFSET ?3")?;
    let rows = statement.query_map(params![document_id, limit as i64, offset as i64], |row| {
      Ok(ChunkInfo { id: row.get(0)?, ordinal: row.get(1)?, location: row.get(2)?, text: row.get(3)? })
    })?;
    rows.collect()
  }

  /// 还没有这个模型向量的片段
  pub fn pending(&self, model: &str, limit: usize) -> rusqlite::Result<Vec<PendingChunk>> {
    let mut statement = self.conn.prepare(
      "SELECT c.id, d.name, c.location, c.text FROM chunks c JOIN documents d ON d.id = c.document_id
       WHERE c.embedding IS NULL OR c.embedding_model IS NOT ?1 ORDER BY d.added_at DESC, c.document_id, c.ordinal LIMIT ?2",
    )?;
    let rows = statement.query_map(params![model, limit as i64], |row| {
      let (id, name, location, text): (i64, String, String, String) = (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
      let heading = if location.is_empty() { format!("《{name}》") } else { format!("《{name}》{location}") };
      Ok(PendingChunk { id, text: format!("{heading}\n{text}") })
    })?;
    rows.collect()
  }

  pub fn set_embeddings(&mut self, model: &str, items: &[EmbeddingItem]) -> rusqlite::Result<usize> {
    let transaction = self.conn.transaction()?;
    let mut updated = 0;
    for item in items.iter().filter(|item| !item.embedding.is_empty()) {
      updated += transaction.execute(
        "UPDATE chunks SET embedding = ?1, embedding_model = ?2 WHERE id = ?3",
        params![encode_embedding(&item.embedding), model, item.id],
      )?;
    }
    transaction.commit()?;
    self.invalidate();
    Ok(updated)
  }

  pub fn stats(&self, model: Option<&str>) -> rusqlite::Result<Stats> {
    let documents = self.conn.query_row("SELECT COUNT(*) FROM documents", [], |row| row.get(0))?;
    let (chunks, embedded) = self.conn.query_row(
      "SELECT COUNT(*), COUNT(CASE WHEN embedding IS NOT NULL AND embedding_model IS ?1 THEN 1 END) FROM chunks",
      [model],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(Stats { documents, chunks, embedded })
  }

  /// 读取所有片段到缓存（同一个模型、知识库没有变动时直接使用缓存）
  fn load_cache(&mut self, model: Option<&str>) -> rusqlite::Result<&Cache> {
    let stale = self.cache.as_ref().is_none_or(|cache| cache.model.as_deref() != model);
    if stale {
      let mut statement = self.conn.prepare("SELECT id, document_id, text, embedding, embedding_model FROM chunks")?;
      let entries = statement
        .query_map([], |row| {
          let text: String = row.get(2)?;
          let blob: Option<Vec<u8>> = row.get(3)?;
          let embedding_model: Option<String> = row.get(4)?;
          let embedding = match (blob, model) {
            (Some(blob), Some(model)) if embedding_model.as_deref() == Some(model) => decode_embedding(&blob),
            _ => None,
          };
          let lowered = text.to_lowercase();
          Ok(Entry { chunk_id: row.get(0)?, document_id: row.get(1)?, length: lowered.chars().count(), text: lowered, embedding })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
      self.cache = Some(Cache { model: model.map(str::to_string), entries });
    }
    Ok(self.cache.as_ref().expect("刚刚加载了缓存"))
  }

  /// 混合检索
  pub fn search(&mut self, request: &SearchRequest) -> rusqlite::Result<Vec<SearchHit>> {
    let model = request.embedding.as_ref().and(request.embedding_model.as_deref());
    let limit = request.limit.unwrap_or(6).clamp(1, 30);
    let filter = request.document_ids.clone();
    let cache = self.load_cache(model)?;
    let entries: Vec<&Entry> = cache.entries.iter().filter(|entry| filter.as_ref().is_none_or(|ids| ids.contains(&entry.document_id))).collect();
    let ranked = rank(&entries, &request.query, request.embedding.as_deref(), limit);
    let picked: Vec<(i64, f32, Option<f32>, f32)> = ranked.iter().map(|item| (entries[item.index].chunk_id, item.score, item.similarity, item.keyword)).collect();

    let mut hits = Vec::new();
    for (chunk_id, score, similarity, keyword) in picked {
      let hit = self.conn.query_row(
        "SELECT c.document_id, d.name, c.location, c.text FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ?1",
        [chunk_id],
        |row| Ok(SearchHit { chunk_id, document_id: row.get(0)?, document: row.get(1)?, location: row.get(2)?, text: row.get(3)?, score, similarity, keyword }),
      );
      if let Ok(hit) = hit {
        hits.push(hit);
      }
    }
    Ok(hits)
  }
}

fn insert_chunks(transaction: &Connection, document_id: i64, chunks: &[Chunk]) -> rusqlite::Result<()> {
  let mut statement = transaction.prepare("INSERT INTO chunks (document_id, ordinal, location, text) VALUES (?1, ?2, ?3, ?4)")?;
  for (index, chunk) in chunks.iter().enumerate() {
    statement.execute(params![document_id, index as i64, chunk.location, chunk.text])?;
  }
  Ok(())
}
