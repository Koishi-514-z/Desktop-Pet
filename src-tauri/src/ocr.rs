//! 屏幕指引：用 Windows 自带的文字识别（Windows.Media.Ocr）找出截图中的每一行文字及其位置。
//! 网页与 Electron 应用（浏览器、VS Code、聊天软件）的内容一般拿不到 UI Automation 元素，
//! 而要点的按钮、菜单、链接大多带着文字：把文字行也编号交给模型选择，箭头就能准确地标在上面。

use serde::Serialize;

/// 识别出的一行文字，位置为截图中的像素
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextLine {
  pub text: String,
  pub x: i32,
  pub y: i32,
  pub width: i32,
  pub height: i32,
}

/// 最多保留多少行文字
const MAX_LINES: usize = 150;
/// 太小的文字行不要（多半是识别出的噪点）
const MIN_HEIGHT: i32 = 6;
/// 每行最多保留的字数
const MAX_TEXT_CHARS: usize = 60;

fn is_cjk(c: char) -> bool {
  matches!(c as u32, 0x3000..=0x303F | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF)
}

/// 中文识别结果中每个字都是一个「词」，行的文字以空格分开（如「开 机 自 启」）：去掉中文之间的空格
pub fn join_words(words: &[String]) -> String {
  let mut text = String::new();
  for word in words.iter().map(|word| word.trim()).filter(|word| !word.is_empty()) {
    let previous_cjk = text.chars().last().is_some_and(is_cjk);
    let next_cjk = word.chars().next().is_some_and(is_cjk);
    if !text.is_empty() && !(previous_cjk && next_cjk) {
      text.push(' ');
    }
    text.push_str(word);
  }
  if text.chars().count() > MAX_TEXT_CHARS {
    text = format!("{}…", text.chars().take(MAX_TEXT_CHARS).collect::<String>());
  }
  text
}

/// 识别出的一个词：文字与位置（左、上、右、下）
#[derive(Clone, Debug)]
pub struct Word {
  pub text: String,
  pub rect: (f32, f32, f32, f32),
}

/// 词与词之间的空隙超过字高的这么多倍时，看作两段文字（如菜单栏上相邻的「文件」「编辑」）
const SEGMENT_GAP: f32 = 0.9;

/// 把一行中的词按间距分成几段：相邻的菜单项、按钮常被识别成同一行，分开后各自编号，箭头才能指到具体的一个
pub fn group_words(words: &[Word]) -> Vec<TextLine> {
  let mut segments: Vec<Vec<&Word>> = Vec::new();
  for word in words {
    let start_new = match segments.last().and_then(|segment| segment.last()) {
      Some(previous) => {
        let height = (previous.rect.3 - previous.rect.1).max(word.rect.3 - word.rect.1);
        word.rect.0 - previous.rect.2 > height * SEGMENT_GAP
      }
      None => true,
    };
    if start_new {
      segments.push(vec![word]);
    }
    else {
      segments.last_mut().unwrap().push(word);
    }
  }
  segments
    .into_iter()
    .map(|segment| {
      let left = segment.iter().map(|word| word.rect.0).fold(f32::MAX, f32::min);
      let top = segment.iter().map(|word| word.rect.1).fold(f32::MAX, f32::min);
      let right = segment.iter().map(|word| word.rect.2).fold(f32::MIN, f32::max);
      let bottom = segment.iter().map(|word| word.rect.3).fold(f32::MIN, f32::max);
      let texts: Vec<String> = segment.iter().map(|word| word.text.clone()).collect();
      TextLine {
        text: join_words(&texts),
        x: left.round() as i32,
        y: top.round() as i32,
        width: (right - left).round() as i32,
        height: (bottom - top).round() as i32,
      }
    })
    .collect()
}

/// 整理识别结果：去掉空行与太小的行，最多保留 MAX_LINES 行（较短的行优先：按钮、菜单上的文字通常很短）
pub fn select_lines(mut lines: Vec<TextLine>) -> Vec<TextLine> {
  lines.retain(|line| !line.text.trim().is_empty() && line.height >= MIN_HEIGHT && line.width >= MIN_HEIGHT);
  if lines.len() > MAX_LINES {
    lines.sort_by_key(|line| line.text.chars().count());
    lines.truncate(MAX_LINES);
    lines.sort_by_key(|line| (line.y, line.x));
  }
  lines
}

/// 识别图片（RGBA）中的文字行；系统没有可用的识别语言等情况下返回空列表
#[cfg(windows)]
pub fn recognize(image: &image::RgbaImage) -> Vec<TextLine> {
  use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

  let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
  let lines = imp::recognize(image).unwrap_or_else(|error| {
    eprintln!("[ocr] 文字识别失败：{error}");
    Vec::new()
  });
  if initialized {
    unsafe { CoUninitialize() };
  }
  select_lines(lines)
}

#[cfg(not(windows))]
pub fn recognize(_image: &image::RgbaImage) -> Vec<TextLine> {
  Vec::new()
}

#[cfg(windows)]
mod imp {
  use image::{imageops, RgbaImage};
  use windows::{
    Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap},
    Media::Ocr::OcrEngine,
    Storage::Streams::DataWriter,
  };

  use super::{group_words, TextLine, Word};

  pub fn recognize(image: &RgbaImage) -> windows::core::Result<Vec<TextLine>> {
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()?;

    // 超过识别的最大尺寸时缩小，结果再按比例换算回原图
    let max = OcrEngine::MaxImageDimension().unwrap_or(10_000).max(1);
    let (width, height) = image.dimensions();
    let scale = if width.max(height) > max { max as f32 / width.max(height) as f32 } else { 1.0 };
    let resized;
    let source = if scale < 1.0 {
      resized = imageops::thumbnail(image, (width as f32 * scale) as u32, (height as f32 * scale) as u32);
      &resized
    }
    else {
      image
    };

    // 识别需要 BGRA 格式
    let mut bytes = source.as_raw().clone();
    for pixel in bytes.as_chunks_mut::<4>().0 {
      pixel.swap(0, 2);
    }
    let writer = DataWriter::new()?;
    writer.WriteBytes(&bytes)?;
    let buffer = writer.DetachBuffer()?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, source.width() as i32, source.height() as i32)?;
    let result = engine.RecognizeAsync(&bitmap)?.join()?;

    let mut lines = Vec::new();
    for line in result.Lines()? {
      let mut words = Vec::new();
      for word in &line.Words()? {
        let rect = word.BoundingRect()?;
        // 换算回原图的位置
        words.push(Word {
          text: word.Text()?.to_string(),
          rect: (rect.X / scale, rect.Y / scale, (rect.X + rect.Width) / scale, (rect.Y + rect.Height) / scale),
        });
      }
      lines.extend(group_words(&words));
    }
    Ok(lines)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn line(text: &str, x: i32, y: i32, width: i32, height: i32) -> TextLine {
    TextLine { text: text.into(), x, y, width, height }
  }

  #[test]
  fn removes_spaces_between_chinese_characters() {
    let words = |items: &[&str]| items.iter().map(|item| item.to_string()).collect::<Vec<_>>();
    assert_eq!(join_words(&words(&["开", "机", "自", "启"])), "开机自启");
    assert_eq!(join_words(&words(&["导出", "PDF", "文件"])), "导出 PDF 文件");
    assert_eq!(join_words(&words(&["Save", "as"])), "Save as");
    assert_eq!(join_words(&words(&["设", "置", "(", "S", ")"])), "设置 ( S )");
  }

  #[test]
  fn splits_lines_at_wide_gaps() {
    let word = |text: &str, left: f32, right: f32| Word { text: text.into(), rect: (left, 10.0, right, 30.0) };
    // 菜单栏：「文件」「编辑」之间隔得很远；「Save as」之间是普通的空格
    let lines = group_words(&[word("文", 0.0, 18.0), word("件", 19.0, 37.0), word("编", 80.0, 98.0), word("辑", 99.0, 117.0), word("Save", 200.0, 240.0), word("as", 246.0, 262.0)]);
    assert_eq!(lines.iter().map(|line| line.text.as_str()).collect::<Vec<_>>(), vec!["文件", "编辑", "Save as"]);
    assert_eq!((lines[1].x, lines[1].width, lines[1].height), (80, 37, 20));
  }

  #[test]
  fn drops_empty_and_tiny_lines_and_keeps_short_ones_when_there_are_too_many() {
    let mut lines = vec![line("  ", 0, 0, 50, 20), line("噪点", 0, 0, 30, 3), line("设置", 10, 10, 40, 18)];
    assert_eq!(select_lines(lines.clone()), vec![line("设置", 10, 10, 40, 18)]);

    lines = (0..160).map(|i| line(&"很长的一段正文".repeat(3), 0, i * 20, 400, 18)).collect();
    lines.push(line("确定", 300, 5000, 40, 18));
    let selected = select_lines(lines);
    assert_eq!(selected.len(), MAX_LINES);
    assert!(selected.iter().any(|item| item.text == "确定"));
    assert!(selected.windows(2).all(|pair| (pair[0].y, pair[0].x) <= (pair[1].y, pair[1].x)));
  }

  /// 需要桌面环境：识别一张画了文字的图片（系统需要装有中文或英文的识别语言）
  #[cfg(windows)]
  #[test]
  #[ignore = "需要桌面环境与系统的文字识别语言"]
  fn recognizes_text_in_open_windows() {
    unsafe {
      windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let window = xcap::Window::all()
      .unwrap()
      .into_iter()
      .find(|w| !w.is_minimized().unwrap_or(true) && w.width().unwrap_or(0) > 400 && !w.title().unwrap_or_default().is_empty())
      .expect("没有打开着的窗口");
    let image = window.capture_image().unwrap();
    let lines = recognize(&image);
    eprintln!("「{}」识别出 {} 行：{:?}", window.title().unwrap_or_default(), lines.len(), lines.iter().take(12).collect::<Vec<_>>());
    assert!(!lines.is_empty());
  }
}
