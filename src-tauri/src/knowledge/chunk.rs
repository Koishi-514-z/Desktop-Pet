//! 把文档的文字切成适合检索的片段：每段约 TARGET_CHARS 字，在标题、换页处尽量另起一段，
//! 相邻的两段有少量重叠（避免一句话被切断后检索不到），并记下每段的位置（如「实施计划 > 预算 · 第 3 页」）。
//!
//! 输入是 files::read_text 提取出的文字：PDF 与 PowerPoint 用「【第 N 页】」分页，Word 与 Markdown 用 # 表示标题，
//! Word 的页眉、脚注等附在「【页眉】」「【脚注】」之后，表格用「【工作表：名称】」分表、每行以行号开头。

/// 每段的目标字数
pub const TARGET_CHARS: usize = 600;
/// 遇到标题或换页时，当前段至少有这么多字才另起一段（太短的小节与下一节合并）
const MIN_CHARS: usize = 200;
/// 另起一段时，带上上一段最后一行作为重叠的最大字数
const OVERLAP_CHARS: usize = 150;
/// 一个文档最多切成多少段
pub const MAX_CHUNKS: usize = 5000;
/// 提取文字时附在正文之后的部分
const APPENDIX_SECTIONS: &[&str] = &["页眉", "页脚", "脚注", "尾注", "批注", "备注"];

#[derive(Debug, Clone, PartialEq)]
pub struct Chunk {
  /// 位置，如「第 3 页」「项目背景 > 预算」「工作表 销售 第 2–40 行」
  pub location: String,
  pub text: String,
}

fn chars(text: &str) -> usize {
  text.chars().count()
}

/// 长的一行按句子拆开，每块不超过 TARGET_CHARS 字；没有句末标点时硬切
fn split_long_line(line: &str) -> Vec<String> {
  if chars(line) <= TARGET_CHARS {
    return vec![line.to_string()];
  }
  let mut sentences = Vec::new();
  let mut current = String::new();
  for c in line.chars() {
    current.push(c);
    if matches!(c, '。' | '！' | '？' | '；' | '!' | '?' | ';') || (c == '.' && current.ends_with(". ")) {
      sentences.push(std::mem::take(&mut current));
    }
  }
  if !current.is_empty() {
    sentences.push(current);
  }
  let mut pieces = Vec::new();
  let mut piece = String::new();
  for sentence in sentences {
    if !piece.is_empty() && chars(&piece) + chars(&sentence) > TARGET_CHARS {
      pieces.push(std::mem::take(&mut piece));
    }
    if chars(&sentence) > TARGET_CHARS {
      let all: Vec<char> = sentence.chars().collect();
      for part in all.chunks(TARGET_CHARS) {
        pieces.push(part.iter().collect());
      }
    }
    else {
      piece.push_str(&sentence);
    }
  }
  if !piece.is_empty() {
    pieces.push(piece);
  }
  pieces.into_iter().map(|piece| piece.trim().to_string()).filter(|piece| !piece.is_empty()).collect()
}

/// 页码范围的写法
fn pages(first: Option<usize>, last: Option<usize>) -> Option<String> {
  match (first, last) {
    (Some(first), Some(last)) if last > first => Some(format!("第 {first}–{last} 页")),
    (Some(page), _) => Some(format!("第 {page} 页")),
    _ => None,
  }
}

/// 正在组装的一段
#[derive(Default)]
struct Builder {
  lines: Vec<String>,
  size: usize,
  first_page: Option<usize>,
  last_page: Option<usize>,
  section: String,
}

struct Chunker {
  chunks: Vec<Chunk>,
  current: Builder,
  page: Option<usize>,
  /// 标题层级：(级别, 标题)
  headings: Vec<(usize, String)>,
  /// 附录段（页眉、脚注、批注、备注）
  appendix: Option<String>,
}

impl Chunker {
  fn section(&self) -> String {
    let mut parts: Vec<&str> = self.headings.iter().map(|(_, title)| title.as_str()).collect();
    if let Some(appendix) = &self.appendix {
      parts.push(appendix);
    }
    parts.join(" > ")
  }

  /// 结束当前段；overlap 为 true 时把最后一行（不太长时）带到下一段
  fn flush(&mut self, overlap: bool) {
    if self.current.lines.is_empty() {
      return;
    }
    let builder = std::mem::take(&mut self.current);
    let location = [Some(builder.section.clone()).filter(|section| !section.is_empty()), pages(builder.first_page, builder.last_page)]
      .into_iter()
      .flatten()
      .collect::<Vec<_>>()
      .join(" · ");
    let carry = builder.lines.last().filter(|line| overlap && builder.lines.len() > 1 && chars(line) <= OVERLAP_CHARS).cloned();
    if self.chunks.len() < MAX_CHUNKS {
      self.chunks.push(Chunk { location, text: builder.lines.join("\n") });
    }
    if let Some(line) = carry {
      self.push_line(&line);
    }
  }

  fn push_line(&mut self, line: &str) {
    if self.current.lines.is_empty() {
      self.current.section = self.section();
      self.current.first_page = self.page;
    }
    self.current.last_page = self.page.or(self.current.last_page);
    self.current.size += chars(line);
    self.current.lines.push(line.to_string());
  }

  fn add_line(&mut self, line: &str) {
    for piece in split_long_line(line) {
      if self.current.size > 0 && self.current.size + chars(&piece) > TARGET_CHARS {
        self.flush(true);
      }
      self.push_line(&piece);
    }
  }

  /// 标题、换页等边界：当前段足够长时另起一段
  fn boundary(&mut self) {
    if self.current.size >= MIN_CHARS {
      self.flush(false);
    }
  }
}

/// 页码标记「【第 N 页】」「【第 N 页（隐藏）】」中的页码
fn page_marker(line: &str) -> Option<usize> {
  let inner = line.strip_prefix("【第 ")?.strip_suffix('】')?;
  inner.split(' ').next()?.parse().ok()
}

/// Markdown 风格的标题：# 标题
fn heading(line: &str) -> Option<(usize, String)> {
  let level = line.chars().take_while(|c| *c == '#').count();
  if level == 0 || level > 6 {
    return None;
  }
  let title = line[level..].strip_prefix(' ')?.trim();
  (!title.is_empty()).then(|| (level, title.to_string()))
}

/// 切分文档的文字
pub fn chunk_text(content: &str, format: &str) -> Vec<Chunk> {
  if format == "spreadsheet" {
    return chunk_sheets(content);
  }
  let mut chunker = Chunker { chunks: Vec::new(), current: Builder::default(), page: None, headings: Vec::new(), appendix: None };
  for line in content.lines() {
    let line = line.trim_end();
    if line.trim().is_empty() || (line.starts_with("（共 ") && line.ends_with(" 页）")) {
      continue;
    }
    if let Some(page) = page_marker(line) {
      chunker.boundary();
      chunker.page = Some(page);
      chunker.appendix = None;
      continue;
    }
    if let Some((level, title)) = heading(line) {
      chunker.boundary();
      chunker.headings.retain(|(existing, _)| *existing < level);
      chunker.headings.push((level, title));
      chunker.appendix = None;
      // 标题本身也是内容，检索时有用
      chunker.add_line(line);
      continue;
    }
    if let Some(name) = line.strip_prefix('【').and_then(|rest| rest.strip_suffix('】')).filter(|name| APPENDIX_SECTIONS.contains(name)) {
      // PowerPoint 的演讲者备注与这一页的内容放在一起；Word 的页眉、页脚、脚注、尾注、批注另起一段
      if name == "备注" {
        chunker.add_line(line);
        continue;
      }
      chunker.boundary();
      chunker.appendix = Some(name.to_string());
      chunker.headings.clear();
      continue;
    }
    chunker.add_line(line);
  }
  chunker.flush(false);
  chunker.chunks
}

/// 表格按工作表切分：每段重复列字母与表头（第一行数据），单独拿出一段也能看懂
fn chunk_sheets(content: &str) -> Vec<Chunk> {
  let mut chunks = Vec::new();
  for sheet in content.split("\n\n") {
    let mut lines = sheet.lines();
    let Some(title) = lines.next() else { continue };
    let name = title.strip_prefix("【工作表：").and_then(|rest| rest.split('】').next()).unwrap_or(title).to_string();
    let columns = lines.next().unwrap_or_default().to_string();
    let rows: Vec<&str> = lines.collect();
    let Some(header) = rows.first() else { continue };
    let row_number = |line: &str| line.split(" | ").next().and_then(|number| number.trim().parse::<usize>().ok());
    let prefix = format!("{columns}\n{header}");
    if rows.len() == 1 {
      // 只有一行：表头本身就是内容
      chunks.push(Chunk { location: format!("工作表 {name}"), text: prefix });
      continue;
    }
    let mut body: Vec<&str> = Vec::new();
    let mut size = 0;
    let mut flush = |body: &mut Vec<&str>| {
      if body.is_empty() || chunks.len() >= MAX_CHUNKS {
        body.clear();
        return;
      }
      let (first, last) = (body.first().and_then(|line| row_number(line)), body.last().and_then(|line| row_number(line)));
      let range = match (first, last) {
        (Some(first), Some(last)) if last > first => format!(" 第 {first}–{last} 行"),
        (Some(row), _) => format!(" 第 {row} 行"),
        _ => String::new(),
      };
      chunks.push(Chunk { location: format!("工作表 {name}{range}"), text: format!("{prefix}\n{}", body.join("\n")) });
      body.clear();
    };
    for line in rows.iter().skip(1) {
      if size > 0 && size + chars(line) > TARGET_CHARS {
        flush(&mut body);
        size = 0;
      }
      size += chars(line);
      body.push(line);
    }
    flush(&mut body);
  }
  chunks
}
