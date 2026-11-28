//! 本地知识库：用户放入的文档（Word、PowerPoint、Excel、PDF、文本），提取文字后切分为片段，
//! 由前端调用 Embedding 模型生成向量，检索时按向量与关键词混合排名（RAG 检索）。
//!
//! 文档复制一份保存在应用数据目录下的 knowledge/files 中（原文件移动或删除后仍然可用，也可以重新切分），
//! 数据库为 knowledge/knowledge.db。同样内容的文件只保存一份。

mod chunk;
mod db;
mod search;

#[cfg(test)]
mod tests;

use std::{
  fs,
  path::{Path, PathBuf},
  sync::Mutex,
  time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::files::{read_bytes, AuthorizedRoots, TEXT_EXTENSIONS};
use chunk::chunk_text;
use db::{ChunkInfo, Document, EmbeddingItem, KnowledgeDb, PendingChunk, SearchHit, SearchRequest, Stats};

/// 单个文档的最大大小
const MAX_FILE_BYTES: u64 = 60 * 1024 * 1024;
/// 加入文件夹时最多加入多少个文件、最多进入几层子文件夹
const MAX_FOLDER_FILES: usize = 200;
const MAX_FOLDER_DEPTH: usize = 4;
/// Office 文件与 PDF；加入文件夹时只加入这些与常见的文本文档（不包括代码）
const OFFICE_EXTENSIONS: &[&str] = &["docx", "pptx", "pdf", "xlsx", "xlsm", "xls", "xlsb", "ods"];
const FOLDER_TEXT_EXTENSIONS: &[&str] = &["txt", "md", "markdown", "csv", "tsv", "html", "htm", "json"];

pub struct KnowledgeState {
  db: Mutex<Result<KnowledgeDb, String>>,
  /// 知识库文件夹（数据库与文档的副本）
  dir: Option<PathBuf>,
}

impl KnowledgeState {
  pub fn open(app: &AppHandle) -> Self {
    let dir = app.path().app_data_dir().map(|dir| dir.join("knowledge"));
    let db = match &dir {
      Ok(dir) => fs::create_dir_all(dir.join("files"))
        .map_err(|e| e.to_string())
        .and_then(|_| KnowledgeDb::open(&dir.join("knowledge.db")).map_err(|e| e.to_string()))
        .map_err(|e| format!("无法打开知识库 {}：{e}", dir.display())),
      Err(e) => Err(format!("无法确定应用数据目录：{e}")),
    };
    if let Err(error) = &db {
      log::error!("{error}");
    }
    Self { db: Mutex::new(db), dir: dir.ok() }
  }
}

fn now_millis() -> i64 {
  SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// 内容的哈希（FNV-1a 64 位），用于去重与保存的文件名
pub fn content_hash(bytes: &[u8]) -> String {
  let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
  for byte in bytes {
    hash ^= u64::from(*byte);
    hash = hash.wrapping_mul(0x0100_0000_01b3);
  }
  format!("{hash:016x}{:08x}", bytes.len())
}

fn extension_of(name: &str) -> String {
  Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// 能放进知识库的文件类型
pub fn is_supported(name: &str) -> bool {
  let extension = extension_of(name);
  OFFICE_EXTENSIONS.contains(&extension.as_str()) || TEXT_EXTENSIONS.contains(&extension.as_str())
}

/// 提取文字并切分，返回 (格式, 字数, 片段)
pub fn prepare(name: &str, bytes: &[u8]) -> Result<(String, i64, Vec<chunk::Chunk>), String> {
  if !is_supported(name) {
    return Err(format!("不支持的文件类型：{name}"));
  }
  let text = read_bytes(name, bytes)?;
  let content = text.content.trim();
  if content.is_empty() {
    return Err(format!("「{name}」中没有可以提取的文字"));
  }
  let chunks = chunk_text(content, text.format);
  if chunks.is_empty() {
    return Err(format!("「{name}」中没有可以提取的文字"));
  }
  Ok((text.format.to_string(), content.chars().count() as i64, chunks))
}

/// 加入一个文件的结果
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddOutcome {
  pub name: String,
  pub document: Option<Document>,
  /// 知识库中已经有内容相同的文档
  pub duplicate: bool,
  pub error: Option<String>,
}

impl AddOutcome {
  fn failed(name: String, error: String) -> Self {
    Self { name, document: None, duplicate: false, error: Some(error) }
  }
}

fn lock(state: &KnowledgeState) -> Result<std::sync::MutexGuard<'_, Result<KnowledgeDb, String>>, String> {
  state.db.lock().map_err(|e| e.to_string())
}

/// 加入一个文件：去重、提取文字与切分、保存副本、写入数据库
fn add_bytes(state: &KnowledgeState, name: &str, bytes: &[u8], source: Option<&str>, model: Option<&str>) -> AddOutcome {
  let name = name.rsplit(['/', '\\']).next().unwrap_or(name).to_string();
  if bytes.len() as u64 > MAX_FILE_BYTES {
    return AddOutcome::failed(name.clone(), format!("「{name}」太大（超过 {} MB）", MAX_FILE_BYTES >> 20));
  }
  let hash = content_hash(bytes);
  {
    let guard = match lock(state) {
      Ok(guard) => guard,
      Err(error) => return AddOutcome::failed(name, error),
    };
    let db = match guard.as_ref() {
      Ok(db) => db,
      Err(error) => return AddOutcome::failed(name, error.clone()),
    };
    if let Ok(Some(id)) = db.find_by_hash(&hash) {
      return AddOutcome { name, document: db.get(id, model).ok().flatten(), duplicate: true, error: None };
    }
  }
  // 提取文字比较慢，不占用数据库
  let (format, chars, chunks) = match prepare(&name, bytes) {
    Ok(prepared) => prepared,
    Err(error) => return AddOutcome::failed(name, error),
  };
  let Some(dir) = &state.dir else { return AddOutcome::failed(name, "无法确定知识库文件夹".into()) };
  let extension = extension_of(&name);
  let file = if extension.is_empty() { hash.clone() } else { format!("{hash}.{extension}") };
  if let Err(error) = fs::write(dir.join("files").join(&file), bytes) {
    return AddOutcome::failed(name, format!("保存文件失败：{error}"));
  }
  let result = lock(state).and_then(|mut guard| {
    let db = guard.as_mut().map_err(|e| e.clone())?;
    let id = db.insert(&name, &file, source, bytes.len() as i64, &hash, &format, chars, &chunks, now_millis()).map_err(|e| e.to_string())?;
    db.get(id, model).map_err(|e| e.to_string())
  });
  match result {
    Ok(document) => AddOutcome { name, document, duplicate: false, error: None },
    Err(error) => AddOutcome::failed(name, error),
  }
}

/// 文件夹中可以加入的文件（跳过隐藏的文件与文件夹，最多 MAX_FOLDER_FILES 个）
fn folder_files(folder: &Path, depth: usize, output: &mut Vec<PathBuf>) {
  let Ok(entries) = fs::read_dir(folder) else { return };
  let mut entries: Vec<PathBuf> = entries.filter_map(|entry| entry.ok().map(|entry| entry.path())).collect();
  entries.sort();
  for path in entries {
    if output.len() >= MAX_FOLDER_FILES {
      return;
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    if name.starts_with('.') || name.starts_with("~$") || name == "node_modules" {
      continue;
    }
    if path.is_dir() {
      if depth < MAX_FOLDER_DEPTH {
        folder_files(&path, depth + 1, output);
      }
    }
    else {
      let extension = extension_of(&name);
      if OFFICE_EXTENSIONS.contains(&extension.as_str()) || FOLDER_TEXT_EXTENSIONS.contains(&extension.as_str()) {
        output.push(path);
      }
    }
  }
}

fn add_path(state: &KnowledgeState, path: &Path, model: Option<&str>) -> AddOutcome {
  let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
  if !is_supported(&name) {
    return AddOutcome::failed(name.clone(), format!("不支持的文件类型：{name}"));
  }
  match fs::metadata(path) {
    Ok(metadata) if metadata.len() > MAX_FILE_BYTES => return AddOutcome::failed(name.clone(), format!("「{name}」太大（超过 {} MB）", MAX_FILE_BYTES >> 20)),
    Err(error) => return AddOutcome::failed(name, format!("读取文件失败：{error}")),
    _ => {}
  }
  match fs::read(path) {
    Ok(bytes) => add_bytes(state, &name, &bytes, Some(&path.display().to_string()), model),
    Err(error) => AddOutcome::failed(name, format!("读取文件失败：{error}")),
  }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
  tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// 在后台线程中访问数据库
async fn with_db<T, F>(app: AppHandle, f: F) -> Result<T, String>
where
  T: Send + 'static,
  F: FnOnce(&mut KnowledgeDb) -> Result<T, String> + Send + 'static,
{
  blocking(move || {
    let state = app.state::<KnowledgeState>();
    let mut guard = lock(&state)?;
    let db = guard.as_mut().map_err(|e| e.clone())?;
    f(db)
  })
  .await
}

// ===== 命令 =====

/// 文档列表；model 为当前的向量模型（统计已经生成向量的片段）
#[tauri::command]
pub async fn knowledge_list(app: AppHandle, model: Option<String>) -> Result<Vec<Document>, String> {
  with_db(app, move |db| db.list(model.as_deref()).map_err(|e| e.to_string())).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeStats {
  #[serde(flatten)]
  stats: Stats,
  /// 知识库文件夹
  path: Option<String>,
}

#[tauri::command]
pub async fn knowledge_stats(app: AppHandle, model: Option<String>) -> Result<KnowledgeStats, String> {
  let path = app.state::<KnowledgeState>().dir.as_ref().map(|dir| dir.display().to_string());
  with_db(app, move |db| Ok(KnowledgeStats { stats: db.stats(model.as_deref()).map_err(|e| e.to_string())?, path })).await
}

/// 从授权的文件夹中加入文件或文件夹（文件夹中的文档，包括子文件夹）
#[tauri::command]
pub async fn knowledge_add_paths(app: AppHandle, roots: Vec<String>, paths: Vec<String>, model: Option<String>) -> Result<Vec<AddOutcome>, String> {
  blocking(move || {
    let roots = AuthorizedRoots::new(&roots)?;
    let state = app.state::<KnowledgeState>();
    let mut outcomes = Vec::new();
    for raw in &paths {
      let path = match roots.resolve(raw) {
        Ok(path) => path,
        Err(error) => {
          outcomes.push(AddOutcome::failed(raw.clone(), error));
          continue;
        }
      };
      if path.is_dir() {
        let mut files = Vec::new();
        folder_files(&path, 0, &mut files);
        if files.is_empty() {
          outcomes.push(AddOutcome::failed(path.display().to_string(), "文件夹中没有可以加入的文档".into()));
        }
        outcomes.extend(files.iter().map(|file| add_path(&state, file, model.as_deref())));
      }
      else {
        outcomes.push(add_path(&state, &path, model.as_deref()));
      }
    }
    Ok(outcomes)
  })
  .await
}

/// 加入拖进来的文件：请求体为文件内容的原始字节，文件名（URL 编码）放在请求头 x-file-name 中
#[tauri::command]
pub async fn knowledge_add_bytes(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<AddOutcome, String> {
  let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
    return Err("需要发送文件的内容".into());
  };
  let header = |name: &str| request.headers().get(name).and_then(|value| value.to_str().ok()).map(str::to_string);
  let name = header("x-file-name").map(|name| percent_decode(&name)).ok_or("缺少文件名")?;
  let model = header("x-embedding-model").map(|model| percent_decode(&model));
  let bytes = bytes.clone();
  blocking(move || Ok(add_bytes(&app.state::<KnowledgeState>(), &name, &bytes, None, model.as_deref()))).await
}

/// 重新提取与切分文档（向量需要重新生成）
#[tauri::command]
pub async fn knowledge_reindex(app: AppHandle, id: i64) -> Result<(), String> {
  blocking(move || {
    let state = app.state::<KnowledgeState>();
    let document = {
      let guard = lock(&state)?;
      let db = guard.as_ref().map_err(|e| e.clone())?;
      db.get(id, None).map_err(|e| e.to_string())?.ok_or("找不到这个文档")?
    };
    let dir = state.dir.as_ref().ok_or("无法确定知识库文件夹")?;
    let bytes = fs::read(dir.join("files").join(&document.file)).map_err(|e| format!("读取保存的文件失败：{e}"))?;
    let (format, chars, chunks) = prepare(&document.name, &bytes)?;
    let mut guard = lock(&state)?;
    let db = guard.as_mut().map_err(|e| e.clone())?;
    db.replace_chunks(id, &format, chars, &chunks, now_millis()).map_err(|e| e.to_string())
  })
  .await
}

/// 从知识库中移除文档（同时删除保存的副本），返回移除的数量
#[tauri::command]
pub async fn knowledge_remove(app: AppHandle, ids: Vec<i64>) -> Result<usize, String> {
  let dir = app.state::<KnowledgeState>().dir.clone();
  with_db(app, move |db| {
    let removed = db.delete(&ids).map_err(|e| e.to_string())?;
    if let Some(dir) = dir {
      for document in &removed {
        let _ = fs::remove_file(dir.join("files").join(&document.file));
      }
    }
    Ok(removed.len())
  })
  .await
}

#[tauri::command]
pub async fn knowledge_chunks(app: AppHandle, document_id: i64, limit: Option<usize>, offset: Option<usize>) -> Result<Vec<ChunkInfo>, String> {
  with_db(app, move |db| db.chunks(document_id, limit.unwrap_or(50), offset.unwrap_or(0)).map_err(|e| e.to_string())).await
}

#[tauri::command]
pub async fn knowledge_pending(app: AppHandle, model: String, limit: usize) -> Result<Vec<PendingChunk>, String> {
  with_db(app, move |db| db.pending(&model, limit).map_err(|e| e.to_string())).await
}

#[tauri::command]
pub async fn knowledge_set_embeddings(app: AppHandle, model: String, items: Vec<EmbeddingItem>) -> Result<usize, String> {
  with_db(app, move |db| db.set_embeddings(&model, &items).map_err(|e| e.to_string())).await
}

#[tauri::command]
pub async fn knowledge_search(app: AppHandle, request: SearchRequest) -> Result<Vec<SearchHit>, String> {
  with_db(app, move |db| db.search(&request).map_err(|e| e.to_string())).await
}

/// 解码网址中的 %XX
fn percent_decode(text: &str) -> String {
  let bytes = text.as_bytes();
  let hex = |byte: u8| (byte as char).to_digit(16).map(|value| value as u8);
  let mut output = Vec::with_capacity(bytes.len());
  let mut index = 0;
  while index < bytes.len() {
    if bytes[index] == b'%'
      && index + 2 < bytes.len()
      && let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2]))
    {
      output.push(high * 16 + low);
      index += 3;
      continue;
    }
    output.push(bytes[index]);
    index += 1;
  }
  String::from_utf8_lossy(&output).into_owned()
}
