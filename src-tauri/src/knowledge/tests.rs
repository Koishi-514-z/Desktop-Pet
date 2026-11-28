//! 知识库：切分、关键词、混合检索与存储

use std::io::{Cursor, Write};

use super::chunk::{chunk_text, Chunk, TARGET_CHARS};
use super::db::{EmbeddingItem, KnowledgeDb, SearchRequest};
use super::search::{rank, terms, Entry};
use super::{content_hash, is_supported, prepare};

fn locations(chunks: &[Chunk]) -> Vec<&str> {
  chunks.iter().map(|chunk| chunk.location.as_str()).collect()
}

// ===== 切分 =====

#[test]
fn splits_pdf_by_pages_and_merges_short_pages() {
  let long = "这是一段很长的正文内容，用来测试按页切分的效果。".repeat(12);
  let content = format!("（共 3 页）\n\n【第 1 页】\n封面标题\n\n【第 2 页】\n{long}\n\n【第 3 页】\n{long}");
  let chunks = chunk_text(&content, "pdf");
  // 第 1 页太短，与第 2 页合并；第 3 页另起一段
  assert_eq!(locations(&chunks), vec!["第 1–2 页", "第 3 页"]);
  assert!(chunks[0].text.starts_with("封面标题\n"));
  assert!(!chunks.iter().any(|chunk| chunk.text.contains("共 3 页")));
}

#[test]
fn keeps_heading_path_and_appendix_sections() {
  let body = "正文".repeat(120);
  let content = format!("# 员工手册\n{body}\n\n## 报销流程\n提交发票后三个工作日内报销。\n### 差旅\n{body}\n\n## 请假\n{body}\n\n【脚注】\n[^1] 以财务部最新通知为准");
  let chunks = chunk_text(&content, "docx");
  assert_eq!(
    locations(&chunks),
    vec!["员工手册", "员工手册 > 报销流程", "员工手册 > 请假", "脚注"]
  );
  // 标题本身也在内容中；太短的小节（报销流程）与下一节（差旅）合并，位置记为这一段开头所在的小节
  assert!(chunks[1].text.starts_with("## 报销流程\n提交发票后三个工作日内报销。\n### 差旅"), "{:?}", chunks[1]);
}

#[test]
fn slides_keep_notes_with_their_page() {
  let content = format!("【第 1 页】\n{}\n【备注】\n讲到这里停顿一下\n\n【第 2 页】\n总结", "要点".repeat(110));
  let chunks = chunk_text(&content, "pptx");
  // 备注与这一页的内容放在同一段
  assert_eq!(locations(&chunks), vec!["第 1 页", "第 2 页"]);
  assert!(chunks[0].text.ends_with("【备注】\n讲到这里停顿一下"), "{:?}", chunks[0]);
}

#[test]
fn long_text_is_split_by_sentences_with_overlap() {
  let paragraphs: Vec<String> = (0..6).map(|index| format!("第{index}段。{}", "内容".repeat(80))).collect();
  let chunks = chunk_text(&paragraphs.join("\n"), "text");
  assert!(chunks.len() >= 2);
  assert!(chunks.iter().all(|chunk| chunk.text.chars().count() <= TARGET_CHARS * 2), "{chunks:?}");
  // 一行特别长时按句子拆开
  let sentence = "这是一个句子。".repeat(200);
  let chunks = chunk_text(&sentence, "text");
  assert!(chunks.len() > 1);
  assert!(chunks.iter().all(|chunk| chunk.text.chars().count() <= TARGET_CHARS + 10 && chunk.text.ends_with('。')), "{chunks:?}");
  // 短的最后一行带到下一段作为重叠
  let lines: Vec<String> = (0..20).map(|index| format!("第{index}行：{}", "字".repeat(40))).collect();
  let chunks = chunk_text(&lines.join("\n"), "text");
  let last_of_first = chunks[0].text.lines().last().unwrap();
  assert_eq!(chunks[1].text.lines().next().unwrap(), last_of_first);
}

#[test]
fn spreadsheets_repeat_column_header_in_each_chunk() {
  let rows: Vec<String> = (2..=60).map(|row| format!("{row} | 产品{row} | {}", row * 100)).collect();
  let content = format!("【工作表：销售】共 60 行 × 2 列\n行 | A | B\n1 | 产品 | 金额\n{}\n\n【工作表：说明】共 1 行 × 1 列\n行 | A\n1 | 单位：元", rows.join("\n"));
  let chunks = chunk_text(&content, "spreadsheet");
  assert!(chunks.len() > 2);
  assert!(chunks[0].location.starts_with("工作表 销售 第 2–"), "{:?}", chunks[0]);
  assert!(chunks.iter().filter(|chunk| chunk.location.starts_with("工作表 销售")).all(|chunk| chunk.text.starts_with("行 | A | B\n1 | 产品 | 金额\n")));
  assert_eq!(chunks.last().unwrap(), &Chunk { location: "工作表 说明".into(), text: "行 | A\n1 | 单位：元".into() });
}

// ===== 关键词与混合排名 =====

#[test]
fn extracts_query_terms() {
  assert_eq!(terms("报销流程是什么？"), vec!["报销", "销流", "流程", "程是", "是什", "什么"]);
  assert_eq!(terms("Q3 OKR 进度"), vec!["q3", "okr", "进度"]);
  assert_eq!(terms("a 合同"), vec!["合同"]);
  assert_eq!(terms("2026"), vec!["2026"]);
}

fn entry(id: i64, document: i64, text: &str, embedding: Option<Vec<f32>>) -> Entry {
  Entry { chunk_id: id, document_id: document, length: text.chars().count(), text: text.to_lowercase(), embedding }
}

#[test]
fn ranks_by_keywords_and_vectors() {
  let entries = [
    entry(1, 1, "差旅费用报销需要提交发票与行程单", Some(vec![0.9, 0.1])),
    entry(2, 1, "年假天数按工龄计算", Some(vec![0.1, 0.9])),
    entry(3, 2, "报销流程：填写报销单，部门经理审批，财务打款", Some(vec![0.8, 0.3])),
    entry(4, 2, "公司地址与联系方式", None),
  ];
  let refs: Vec<&Entry> = entries.iter().collect();
  // 只有关键词：包含「报销」「流程」的片段排在前面，没有命中的不返回
  let ranked = rank(&refs, "报销流程", None, 5);
  assert_eq!(ranked.iter().map(|item| entries[item.index].chunk_id).collect::<Vec<_>>(), vec![3, 1]);
  assert!(ranked.iter().all(|item| item.similarity.is_none()));

  // 向量与关键词一起：向量相近、关键词也命中的排在最前面
  let ranked = rank(&refs, "报销流程", Some(&[1.0, 0.35]), 3);
  assert_eq!(entries[ranked[0].index].chunk_id, 3);
  assert!(ranked[0].similarity.unwrap() > 0.9);
  // 只有向量相近、关键词没有命中的也会返回
  let ranked = rank(&refs, "请问休假规定", Some(&[0.0, 1.0]), 2);
  assert_eq!(entries[ranked[0].index].chunk_id, 2);
}

// ===== 存储与检索 =====

fn chunks(texts: &[&str]) -> Vec<Chunk> {
  texts.iter().enumerate().map(|(index, text)| Chunk { location: format!("第 {} 页", index + 1), text: text.to_string() }).collect()
}

#[test]
fn stores_documents_and_searches() {
  let mut db = KnowledgeDb::open_in_memory().unwrap();
  let handbook = db.insert("员工手册.pdf", "a.pdf", Some("C:\\docs\\员工手册.pdf"), 100, "h1", "pdf", 40, &chunks(&["报销流程：先提交发票", "年假按工龄计算"]), 1).unwrap();
  let contract = db.insert("合同.docx", "b.docx", None, 50, "h2", "docx", 20, &chunks(&["合同期限三年，报销另行约定"]), 2).unwrap();
  assert_eq!(db.find_by_hash("h1").unwrap(), Some(handbook));

  let list = db.list(Some("m")).unwrap();
  assert_eq!(list.iter().map(|doc| (doc.name.as_str(), doc.chunks, doc.embedded)).collect::<Vec<_>>(), vec![("合同.docx", 1, 0), ("员工手册.pdf", 2, 0)]);

  // 待生成向量的片段带着文档名与位置
  let pending = db.pending("m", 10).unwrap();
  assert_eq!(pending.len(), 3);
  assert_eq!(pending[0].text, "《合同.docx》第 1 页\n合同期限三年，报销另行约定");

  // 没有向量时只按关键词
  let search = |db: &mut KnowledgeDb, query: &str, embedding: Option<Vec<f32>>, ids: Option<Vec<i64>>| {
    db.search(&SearchRequest { query: query.into(), embedding, embedding_model: Some("m".into()), limit: Some(5), document_ids: ids }).unwrap()
  };
  let hits = search(&mut db, "报销", None, None);
  assert_eq!(hits.len(), 2);
  assert!(hits.iter().all(|hit| hit.text.contains("报销") && hit.similarity.is_none()));
  // 只在某个文档中检索
  let hits = search(&mut db, "报销", None, Some(vec![contract]));
  assert_eq!(hits.iter().map(|hit| hit.document.as_str()).collect::<Vec<_>>(), vec!["合同.docx"]);

  // 生成向量后：缓存失效，向量参与排名
  let items: Vec<EmbeddingItem> = pending
    .iter()
    .map(|item| EmbeddingItem { id: item.id, embedding: if item.text.contains("年假") { vec![0.0, 1.0] } else { vec![1.0, 0.0] } })
    .collect();
  assert_eq!(db.set_embeddings("m", &items).unwrap(), 3);
  assert_eq!(db.stats(Some("m")).unwrap().embedded, 3);
  let hits = search(&mut db, "休假怎么算", Some(vec![0.0, 1.0]), None);
  assert_eq!(hits[0].text, "年假按工龄计算");
  assert_eq!(hits[0].location, "第 2 页");
  assert!(hits[0].similarity.unwrap() > 0.99);
  // 换了模型：之前的向量不能用，统计为 0
  assert_eq!(db.stats(Some("other")).unwrap().embedded, 0);
  assert_eq!(db.pending("other", 10).unwrap().len(), 3);

  // 重新切分：片段与向量都换掉
  db.replace_chunks(handbook, "pdf", 10, &chunks(&["新的内容"]), 3).unwrap();
  assert_eq!(db.get(handbook, Some("m")).unwrap().map(|doc| (doc.chunks, doc.embedded)), Some((1, 0)));
  // 删除：片段一起删除，检索不到
  assert_eq!(db.delete(&[contract, 999]).unwrap().len(), 1);
  assert!(search(&mut db, "合同期限", None, None).is_empty());
  assert_eq!(db.stats(None).unwrap().chunks, 1);
}

// ===== 提取文字 =====

#[test]
fn prepares_supported_documents() {
  let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
  zip.start_file("word/document.xml", zip::write::SimpleFileOptions::default()).unwrap();
  zip
    .write_all(r#"<w:document><w:body><w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>报销流程</w:t></w:r></w:p><w:p><w:r><w:t>提交发票。</w:t></w:r></w:p></w:body></w:document>"#.as_bytes())
    .unwrap();
  let bytes = zip.finish().unwrap().into_inner();
  let (format, chars, chunks) = prepare("手册.docx", &bytes).unwrap();
  assert_eq!((format.as_str(), chars), ("docx", 12));
  assert_eq!(chunks, vec![Chunk { location: "报销流程".into(), text: "# 报销流程\n提交发票。".into() }]);

  assert!(prepare("照片.png", b"x").unwrap_err().contains("不支持"));
  assert!(prepare("空.txt", b"   ").unwrap_err().contains("没有可以提取的文字"));
  assert!(is_supported("笔记.MD") && is_supported("表.xlsx") && !is_supported("程序.exe"));
  assert_eq!(content_hash(b"abc"), content_hash(b"abc"));
  assert_ne!(content_hash(b"abc"), content_hash(b"abd"));
}
