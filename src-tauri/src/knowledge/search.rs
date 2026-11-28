//! 混合检索：向量（余弦相似度）与关键词（BM25）各排一次，再用倒数排名融合（RRF）合并。
//! 没有配置 Embedding 模型、或者片段还没有生成向量时，只按关键词检索。
//!
//! 关键词：中文没有空格分词，按相邻的两个字切分（「报销流程」→「报销」「销流」「流程」），英文、数字按整词。

use std::collections::HashMap;

/// 检索时参与排名的一段
pub struct Entry {
  pub chunk_id: i64,
  pub document_id: i64,
  /// 小写的文字，用于关键词匹配
  pub text: String,
  pub length: usize,
  pub embedding: Option<Vec<f32>>,
}

/// 每种排名取前多少段参与融合
const CANDIDATES: usize = 50;
/// RRF 的常数
const RRF_K: f32 = 60.0;
/// BM25 的参数
const K1: f32 = 1.2;
const B: f32 = 0.75;

#[derive(Debug, Clone, PartialEq)]
pub struct Ranked {
  pub index: usize,
  pub score: f32,
  pub similarity: Option<f32>,
  pub keyword: f32,
}

fn is_cjk(c: char) -> bool {
  matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF)
}

/// 查询中的关键词（小写、去重）
pub fn terms(query: &str) -> Vec<String> {
  let mut terms: Vec<String> = Vec::new();
  let mut push = |term: String| {
    if !terms.contains(&term) {
      terms.push(term);
    }
  };
  let lowered = query.to_lowercase();
  let mut word = String::new();
  let mut han: Vec<char> = Vec::new();
  let flush_han = |han: &mut Vec<char>, push: &mut dyn FnMut(String)| {
    match han.len() {
      0 => {}
      1 => push(han[0].to_string()),
      _ => han.windows(2).for_each(|pair| push(pair.iter().collect())),
    }
    han.clear();
  };
  for c in lowered.chars() {
    if is_cjk(c) {
      if !word.is_empty() {
        push(std::mem::take(&mut word));
      }
      han.push(c);
    }
    else if c.is_alphanumeric() {
      flush_han(&mut han, &mut push);
      word.push(c);
    }
    else {
      flush_han(&mut han, &mut push);
      if !word.is_empty() {
        push(std::mem::take(&mut word));
      }
    }
  }
  flush_han(&mut han, &mut push);
  if !word.is_empty() {
    push(word);
  }
  // 单个英文字母没有意义
  terms.retain(|term| term.chars().count() > 1 || term.chars().all(is_cjk) || term.chars().all(|c| c.is_ascii_digit()));
  terms
}

pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
  let (mut dot, mut norm_a, mut norm_b) = (0.0f32, 0.0f32, 0.0f32);
  for (x, y) in a.iter().zip(b) {
    dot += x * y;
    norm_a += x * x;
    norm_b += y * y;
  }
  if norm_a <= f32::EPSILON || norm_b <= f32::EPSILON {
    return 0.0;
  }
  dot / (norm_a.sqrt() * norm_b.sqrt())
}

/// 每一段的 BM25 关键词得分
fn keyword_scores(entries: &[&Entry], terms: &[String]) -> Vec<f32> {
  if terms.is_empty() || entries.is_empty() {
    return vec![0.0; entries.len()];
  }
  let count = entries.len() as f32;
  let average = entries.iter().map(|entry| entry.length).sum::<usize>() as f32 / count;
  let frequencies: Vec<HashMap<&str, usize>> = entries
    .iter()
    .map(|entry| terms.iter().map(|term| (term.as_str(), entry.text.matches(term.as_str()).count())).filter(|(_, tf)| *tf > 0).collect())
    .collect();
  let idf: HashMap<&str, f32> = terms
    .iter()
    .map(|term| {
      let containing = frequencies.iter().filter(|map| map.contains_key(term.as_str())).count() as f32;
      (term.as_str(), ((count - containing + 0.5) / (containing + 0.5) + 1.0).ln())
    })
    .collect();
  entries
    .iter()
    .zip(&frequencies)
    .map(|(entry, map)| {
      let norm = K1 * (1.0 - B + B * entry.length as f32 / average.max(1.0));
      map.iter().map(|(term, tf)| idf[term] * (*tf as f32 * (K1 + 1.0)) / (*tf as f32 + norm)).sum()
    })
    .collect()
}

/// 混合排名，返回前 limit 段（index 为在 entries 中的位置）
pub fn rank(entries: &[&Entry], query: &str, embedding: Option<&[f32]>, limit: usize) -> Vec<Ranked> {
  let terms = terms(query);
  let keywords = keyword_scores(entries, &terms);
  let similarities: Vec<Option<f32>> = entries
    .iter()
    .map(|entry| match (embedding, &entry.embedding) {
      (Some(query), Some(vector)) if query.len() == vector.len() => Some(cosine_similarity(query, vector)),
      _ => None,
    })
    .collect();

  let mut by_vector: Vec<usize> = (0..entries.len()).filter(|index| similarities[*index].is_some()).collect();
  by_vector.sort_by(|a, b| similarities[*b].partial_cmp(&similarities[*a]).unwrap_or(std::cmp::Ordering::Equal));
  by_vector.truncate(CANDIDATES);
  let mut by_keyword: Vec<usize> = (0..entries.len()).filter(|index| keywords[*index] > 0.0).collect();
  by_keyword.sort_by(|a, b| keywords[*b].partial_cmp(&keywords[*a]).unwrap_or(std::cmp::Ordering::Equal));
  by_keyword.truncate(CANDIDATES);

  let mut fused: HashMap<usize, f32> = HashMap::new();
  for list in [&by_vector, &by_keyword] {
    for (position, index) in list.iter().enumerate() {
      *fused.entry(*index).or_default() += 1.0 / (RRF_K + position as f32 + 1.0);
    }
  }
  let mut ranked: Vec<Ranked> = fused
    .into_iter()
    .map(|(index, score)| Ranked { index, score, similarity: similarities[index], keyword: keywords[index] })
    .collect();
  ranked.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal).then(a.index.cmp(&b.index)));
  ranked.truncate(limit);
  ranked
}
